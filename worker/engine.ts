export const PING_INTERVAL_MS = 25_000
const PING_TIMEOUT_MS = 20_000
const UPGRADE_TIMEOUT_MS = 10_000
export const MAX_PAYLOAD = 1_000_000
const SEPARATOR = '\x1e'

export const generateId = () =>
	btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(15))))
		.replace(/\//g, '_')
		.replace(/\+/g, '-')

// The socket.io socket riding a session, as a hibernated websocket remembers it.
export interface SocketState {
	id: string
	rooms: string[]
}

// What a hibernatable websocket carries across a wake, so the session can be
// rebuilt without the memory it lived in. A probe belongs to a polling
// session, which never survives a wake.
export type Attachment =
	| { kind: 'session'; sid: string; pingedAt: number | null; socket: SocketState | null }
	| { kind: 'probe'; sid: string }

export interface EngineListener {
	onMessage(data: string): void
	onClose(reason: string): void
	state(): SocketState | null
}

type PendingPoll = (payload: string) => void

type Transport =
	| { name: 'polling'; poll: PendingPoll | null }
	| {
		name: 'upgrading'
		poll: PendingPoll | null
		probe: WebSocket
		// After the probe ping, held polls are released with a noop so the
		// client can pause polling and send the upgrade packet.
		probed: boolean
		timer: ReturnType<typeof setTimeout>
	}
	| { name: 'websocket'; ws: WebSocket }
	| { name: 'closed' }

const closeQuietly = (ws: WebSocket) => {
	try {
		ws.close()
	} catch {}
}

// One Engine.IO v4 connection, modelled on engine.io 6.2's Socket and its
// polling and websocket transports. Heartbeats are driven from outside through
// tick(), and websocket events arrive through onSocketMessage/onSocketEnd, so
// a hibernated object holds no timers or listeners for its websockets.
export class EngineSession {
	private transport: Transport
	private readonly buffer: string[] = []
	private readonly listener: EngineListener
	// A polling session lives only in memory, so it keeps the object from
	// hibernating under it; a pending timer is what the runtime waits for.
	private awake: ReturnType<typeof setTimeout> | null = null

	private constructor(
		readonly sid: string,
		transport: Transport,
		// When the unanswered ping went out; null once any packet arrives.
		private pingedAt: number | null,
		createListener: (session: EngineSession) => EngineListener,
	) {
		this.transport = transport
		this.listener = createListener(this)
	}

	static polling(sid: string, createListener: (session: EngineSession) => EngineListener) {
		const session = new EngineSession(sid, { name: 'polling', poll: null }, null, createListener)
		session.open(['websocket'])
		session.stayAwake()
		return session
	}

	static websocket(sid: string, ws: WebSocket, createListener: (session: EngineSession) => EngineListener) {
		const session = new EngineSession(sid, { name: 'websocket', ws }, null, createListener)
		session.open([])
		session.saveState()
		return session
	}

	static restore(
		ws: WebSocket,
		{ sid, pingedAt }: { sid: string; pingedAt: number | null },
		createListener: (session: EngineSession) => EngineListener,
	) {
		return new EngineSession(sid, { name: 'websocket', ws }, pingedAt, createListener)
	}

	get transportName(): 'polling' | 'websocket' | 'closed' {
		return this.transport.name === 'upgrading' ? 'polling' : this.transport.name
	}

	get canUpgrade() {
		return this.transport.name === 'polling'
	}

	send(packet: string) {
		const transport = this.transport
		if (transport.name === 'closed') return
		if (transport.name === 'websocket') return this.sendOn(transport.ws, packet)
		this.buffer.push(packet)
		// Packets emitted in the same turn (an ack, a broadcast, a replay) leave
		// in one poll response instead of one round trip each.
		queueMicrotask(() => this.flushPoll())
	}

	poll(): Response | Promise<Response> {
		const transport = this.transport
		if (transport.name !== 'polling' && transport.name !== 'upgrading') {
			return new Response(null, { status: 400 })
		}
		if (transport.poll) {
			this.close('transport error')
			return new Response(null, { status: 500 })
		}
		return new Promise((resolve) => {
			transport.poll = (payload) => resolve(new Response(payload, {
				headers: { 'Content-Type': 'text/plain; charset=UTF-8' },
			}))
			this.flushPoll()
		})
	}

	receive(body: string): Response {
		for (const packet of body.split(SEPARATOR)) {
			if (this.transport.name === 'closed') break
			if (packet === '1') this.close('transport close')
			else this.onPacket(packet)
		}
		return new Response('ok', { headers: { 'Content-Type': 'text/html' } })
	}

	upgrade(probe: WebSocket) {
		const transport = this.transport
		if (transport.name !== 'polling') return closeQuietly(probe)
		this.transport = {
			name: 'upgrading',
			poll: transport.poll,
			probe,
			probed: false,
			timer: setTimeout(() => this.abortUpgrade(), UPGRADE_TIMEOUT_MS),
		}
	}

	// One heartbeat for every session at once; see SyncerHub.alarm. A session
	// that sent nothing since the previous tick's ping is dead, so it is reaped
	// one pingInterval after that ping rather than engine.io's pingTimeout.
	tick(now: number) {
		if (this.pingedAt !== null) return this.close('ping timeout')
		this.pingedAt = now
		this.send('2')
		this.saveState()
		this.stayAwake()
	}

	private stayAwake() {
		clearTimeout(this.awake)
		const transport = this.transport.name
		this.awake = transport === 'polling' || transport === 'upgrading'
			? setTimeout(() => {}, 2 * PING_INTERVAL_MS)
			: null
	}

	// Mirrors the session into its websocket's attachment. Polling sessions
	// have nowhere to put it and die with the object's memory.
	saveState() {
		const transport = this.transport
		if (transport.name !== 'websocket') return
		const attachment: Attachment = {
			kind: 'session',
			sid: this.sid,
			pingedAt: this.pingedAt,
			socket: this.listener.state(),
		}
		try {
			transport.ws.serializeAttachment(attachment)
		} catch (err) {
			// Over the 16 KiB attachment limit (absurd room names): a session that
			// cannot be rebuilt after a wake must not pretend it can. Deferred so
			// the handler that grew the state finishes first.
			console.error(`[engine] cannot persist session ${this.sid}:`, err)
			queueMicrotask(() => this.close('transport error'))
		}
	}

	onSocketMessage(ws: WebSocket, data: string | ArrayBuffer) {
		const transport = this.transport
		if (transport.name === 'websocket' && transport.ws === ws) {
			if (typeof data !== 'string' || data.length > MAX_PAYLOAD) return this.close('parse error')
			this.onPacket(data)
			return this.saveState()
		}
		if (transport.name !== 'upgrading' || transport.probe !== ws) return
		if (data === '2probe') {
			this.sendOn(ws, '3probe')
			transport.probed = true
			this.flushPoll()
		} else if (data === '5') {
			clearTimeout(transport.timer)
			transport.poll?.('1')
			this.transport = { name: 'websocket', ws }
			for (const packet of this.buffer.splice(0)) this.sendOn(ws, packet)
			this.saveState()
			this.stayAwake()
		} else {
			this.abortUpgrade()
		}
	}

	onSocketEnd(ws: WebSocket) {
		const transport = this.transport
		if (transport.name === 'upgrading' && transport.probe === ws) this.abortUpgrade()
		else if (transport.name === 'websocket' && transport.ws === ws) this.close('transport close')
	}

	close(reason: string) {
		const transport = this.transport
		if (transport.name === 'closed') return
		this.transport = { name: 'closed' }
		this.stayAwake()
		if (transport.name === 'websocket') {
			// Until the client completes the close handshake the websocket can
			// still be handed back after a wake; it must not rebuild this session.
			transport.ws.serializeAttachment(null)
			closeQuietly(transport.ws)
		} else {
			if (transport.name === 'upgrading') {
				clearTimeout(transport.timer)
				closeQuietly(transport.probe)
			}
			transport.poll?.('1')
		}
		this.listener.onClose(reason)
	}

	private open(upgrades: string[]) {
		this.send('0' + JSON.stringify({
			sid: this.sid,
			upgrades,
			pingInterval: PING_INTERVAL_MS,
			pingTimeout: PING_TIMEOUT_MS,
			maxPayload: MAX_PAYLOAD,
		}))
	}

	private onPacket(packet: string) {
		this.pingedAt = null
		switch (packet.charAt(0)) {
			case '4':
				return this.listener.onMessage(packet.slice(1))
			case '2':
				return this.close('invalid heartbeat direction')
			case '0':
			case '1':
			case '3':
			case '5':
			case '6':
				return
			default:
				return this.close('parse error')
		}
	}

	private flushPoll() {
		const transport = this.transport
		if ((transport.name !== 'polling' && transport.name !== 'upgrading') || !transport.poll) return
		if (!this.buffer.length) {
			if (transport.name !== 'upgrading' || !transport.probed) return
			this.buffer.push('6')
		}
		const respond = transport.poll
		transport.poll = null
		respond(this.buffer.splice(0).join(SEPARATOR))
	}

	private abortUpgrade() {
		const transport = this.transport
		if (transport.name !== 'upgrading') return
		clearTimeout(transport.timer)
		closeQuietly(transport.probe)
		this.transport = { name: 'polling', poll: transport.poll }
	}

	private sendOn(ws: WebSocket, packet: string) {
		try {
			ws.send(packet)
		} catch {
			if (this.transport.name === 'websocket' && this.transport.ws === ws) this.close('transport error')
			else this.abortUpgrade()
		}
	}
}
