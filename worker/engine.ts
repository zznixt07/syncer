const PING_INTERVAL_MS = 25_000
const PING_TIMEOUT_MS = 20_000
const UPGRADE_TIMEOUT_MS = 10_000
export const MAX_PAYLOAD = 1_000_000
const SEPARATOR = '\x1e'

export const generateId = () =>
	btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(15))))
		.replace(/\//g, '_')
		.replace(/\+/g, '-')

export interface EngineListener {
	onMessage(data: string): void
	onClose(reason: string): void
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
// polling and websocket transports.
export class EngineSession {
	private transport: Transport
	private readonly buffer: string[] = []
	private pingTimer: ReturnType<typeof setTimeout> | null = null
	private deadline: ReturnType<typeof setTimeout> | null = null
	private readonly listener: EngineListener

	private constructor(
		readonly sid: string,
		transport: Transport,
		createListener: (session: EngineSession) => EngineListener,
	) {
		this.transport = transport
		this.listener = createListener(this)
	}

	static polling(sid: string, createListener: (session: EngineSession) => EngineListener) {
		const session = new EngineSession(sid, { name: 'polling', poll: null }, createListener)
		session.open(['websocket'])
		return session
	}

	static websocket(sid: string, ws: WebSocket, createListener: (session: EngineSession) => EngineListener) {
		const session = new EngineSession(sid, { name: 'websocket', ws }, createListener)
		session.listen(ws)
		session.open([])
		return session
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
		this.listen(probe)
	}

	close(reason: string) {
		const transport = this.transport
		if (transport.name === 'closed') return
		this.transport = { name: 'closed' }
		clearTimeout(this.pingTimer)
		clearTimeout(this.deadline)
		if (transport.name === 'websocket') {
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
		this.schedulePing()
	}

	private schedulePing() {
		clearTimeout(this.pingTimer)
		this.pingTimer = setTimeout(() => {
			this.send('2')
			this.expectPacketWithin(PING_TIMEOUT_MS)
		}, PING_INTERVAL_MS)
	}

	private expectPacketWithin(ms: number) {
		clearTimeout(this.deadline)
		this.deadline = setTimeout(() => this.close('ping timeout'), ms)
	}

	private onPacket(packet: string) {
		this.expectPacketWithin(PING_INTERVAL_MS + PING_TIMEOUT_MS)
		switch (packet.charAt(0)) {
			case '3':
				return this.schedulePing()
			case '4':
				return this.listener.onMessage(packet.slice(1))
			case '2':
				return this.close('invalid heartbeat direction')
			case '0':
			case '1':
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

	private listen(ws: WebSocket) {
		ws.addEventListener('message', (event) => {
			try {
				this.onSocketMessage(ws, event.data)
			} catch (err) {
				console.error(`[engine] dropped a websocket message from ${this.sid}:`, err)
			}
		})
		const onEnd = () => {
			const transport = this.transport
			if (transport.name === 'upgrading' && transport.probe === ws) this.abortUpgrade()
			else if (transport.name === 'websocket' && transport.ws === ws) this.close('transport close')
		}
		ws.addEventListener('close', onEnd)
		ws.addEventListener('error', onEnd)
	}

	private onSocketMessage(ws: WebSocket, data: string | ArrayBuffer) {
		const transport = this.transport
		if (transport.name === 'websocket' && transport.ws === ws) {
			if (typeof data !== 'string' || data.length > MAX_PAYLOAD) return this.close('parse error')
			return this.onPacket(data)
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
		} else {
			this.abortUpgrade()
		}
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
