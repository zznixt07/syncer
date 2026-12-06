import { attachSyncHandlers, cleanupStaleRooms, RoomInfo } from '../sync'
import { Attachment, EngineSession, generateId, MAX_PAYLOAD, PING_INTERVAL_MS, SocketState } from './engine'
import { SocketServer } from './socketio'

interface Env {
	SYNCER_HUB: DurableObjectNamespace
	// Set by test/cf-lifecycle-check.js to count wakes from hibernation.
	LOG_WAKES?: string
}

const enum EngineError {
	UNKNOWN_TRANSPORT = 0,
	UNKNOWN_SID = 1,
	BAD_HANDSHAKE_METHOD = 2,
	BAD_REQUEST = 3,
	UNSUPPORTED_PROTOCOL_VERSION = 5,
}

const ERROR_MESSAGES: Record<EngineError, string> = {
	[EngineError.UNKNOWN_TRANSPORT]: 'Transport unknown',
	[EngineError.UNKNOWN_SID]: 'Session ID unknown',
	[EngineError.BAD_HANDSHAKE_METHOD]: 'Bad handshake method',
	[EngineError.BAD_REQUEST]: 'Bad request',
	[EngineError.UNSUPPORTED_PROTOCOL_VERSION]: 'Unsupported protocol version',
}

const reject = (code: EngineError, isUpgrade: boolean) => isUpgrade
	? new Response(ERROR_MESSAGES[code], { status: 400, headers: { 'Content-Type': 'text/html' } })
	: Response.json({ code, message: ERROR_MESSAGES[code] }, { status: 400 })

// What the `cors` middleware answers for socket.io's `cors: { origin: '*' }`.
const preflight = (request: Request) => {
	const headers = new Headers({
		'Access-Control-Allow-Methods': 'GET,HEAD,PUT,PATCH,POST,DELETE',
		Vary: 'Access-Control-Request-Headers',
		'Content-Length': '0',
	})
	const requested = request.headers.get('Access-Control-Request-Headers')
	if (requested) headers.set('Access-Control-Allow-Headers', requested)
	return new Response(null, { status: 204, headers })
}

const ROOM_KEY_PREFIX = 'room:'

const closeQuietly = (ws: WebSocket) => {
	try {
		ws.close()
	} catch {}
}

// Every session and room lives in this one object, as they did in the single
// Node process, so list_rooms is global. Rooms are also kept in storage, and
// websocket sessions in their hibernatable websockets' attachments, so both
// outlive the object's memory. Polling sessions do not.
export class SyncerHub implements DurableObject {
	private readonly sessions = new Map<string, EngineSession>()
	private readonly io = new SocketServer(() => this.saveRooms())
	private readonly rooms = new Map<string, RoomInfo>()
	// Each room as last written, so unchanged rooms cost no storage writes.
	private readonly savedRooms = new Map<string, string>()
	private tickArmed = false

	constructor(private readonly ctx: DurableObjectState, env: Env) {
		attachSyncHandlers(this.io, this.io, this.rooms)
		for (const ws of ctx.getWebSockets()) this.restore(ws)
		if (env.LOG_WAKES) console.log(`[hub] started with ${this.sessions.size} websocket sessions`)
		ctx.blockConcurrencyWhile(async () => {
			for (const [key, json] of await ctx.storage.list<string>({ prefix: ROOM_KEY_PREFIX })) {
				const roomName = key.slice(ROOM_KEY_PREFIX.length)
				this.rooms.set(roomName, JSON.parse(json))
				this.savedRooms.set(roomName, json)
			}
			// An owner on a websocket that slept through this restart keeps its
			// room; any other owner is gone and can reclaim with its token.
			const now = Date.now()
			for (const room of this.rooms.values()) {
				if (room.id && !this.io.has(room.id)) {
					room.id = null
					room.disconnectedAt = now
				}
			}
			cleanupStaleRooms(this.rooms, now)
			this.saveRooms()
			this.tickArmed = await ctx.storage.getAlarm() !== null
			if (this.sessions.size) this.armTick()
		})
	}

	// One alarm pings every session, reaps the silent ones and expires stale
	// rooms, so nothing but this alarm needs the object awake between packets.
	async alarm() {
		this.tickArmed = false
		const now = Date.now()
		for (const session of [...this.sessions.values()]) session.tick(now)
		cleanupStaleRooms(this.rooms, now)
		this.saveRooms()
		if (this.sessions.size) this.armTick()
	}

	webSocketMessage(ws: WebSocket, message: string | ArrayBuffer) {
		try {
			this.sessionOf(ws)?.onSocketMessage(ws, message)
		} catch (err) {
			console.error('[hub] dropped a websocket message:', err)
		}
	}

	webSocketClose(ws: WebSocket) {
		this.sessionOf(ws)?.onSocketEnd(ws)
		closeQuietly(ws)
	}

	webSocketError(ws: WebSocket) {
		this.sessionOf(ws)?.onSocketEnd(ws)
	}

	async fetch(request: Request): Promise<Response> {
		let response: Response
		try {
			response = await this.route(request)
		} catch (err) {
			console.error('[hub] request failed:', err)
			response = new Response(null, { status: 500 })
		}
		if (response.status !== 101) response.headers.set('Access-Control-Allow-Origin', '*')
		return response
	}

	private async route(request: Request): Promise<Response> {
		if (request.method === 'OPTIONS') return preflight(request)
		const query = new URL(request.url).searchParams
		const transport = query.get('transport')
		const isUpgrade = request.headers.get('Upgrade')?.toLowerCase() === 'websocket'
		if (transport !== 'polling' && transport !== 'websocket') {
			return reject(EngineError.UNKNOWN_TRANSPORT, isUpgrade)
		}

		const sid = query.get('sid')
		if (sid) {
			const session = this.sessions.get(sid)
			if (!session) return reject(EngineError.UNKNOWN_SID, isUpgrade)
			if (isUpgrade) {
				if (transport !== 'websocket' || !session.canUpgrade) return reject(EngineError.BAD_REQUEST, true)
				const { server, response } = this.acceptWebSocket({ kind: 'probe', sid })
				session.upgrade(server)
				return response
			}
			if (session.transportName !== transport) return reject(EngineError.BAD_REQUEST, false)
			if (request.method === 'GET') return session.poll()
			if (request.method !== 'POST') return new Response(null, { status: 500 })
			const body = await request.arrayBuffer()
			if (body.byteLength > MAX_PAYLOAD) return new Response(null, { status: 413 })
			return session.receive(new TextDecoder().decode(body))
		}

		if (request.method !== 'GET') return reject(EngineError.BAD_HANDSHAKE_METHOD, isUpgrade)
		if (transport === 'websocket' && !isUpgrade) return reject(EngineError.BAD_REQUEST, false)
		if (query.get('EIO') !== '4') return reject(EngineError.UNSUPPORTED_PROTOCOL_VERSION, isUpgrade)
		if (isUpgrade && transport !== 'websocket') return reject(EngineError.BAD_REQUEST, true)

		const newSid = generateId()
		this.armTick()
		if (transport === 'polling') {
			return this.track(EngineSession.polling(newSid, this.clientFactory(newSid, null))).poll()
		}
		const { server, response } = this.acceptWebSocket(null)
		this.track(EngineSession.websocket(newSid, server, this.clientFactory(newSid, null)))
		return response
	}

	private restore(ws: WebSocket) {
		const attachment = ws.deserializeAttachment() as Attachment | null
		if (attachment?.kind !== 'session') return closeQuietly(ws)
		this.track(EngineSession.restore(ws, attachment, this.clientFactory(attachment.sid, attachment.socket)))
	}

	private clientFactory(sid: string, restored: SocketState | null) {
		return (session: EngineSession) => this.io.createClient(session, () => this.sessions.delete(sid), restored)
	}

	private track(session: EngineSession) {
		this.sessions.set(session.sid, session)
		return session
	}

	private sessionOf(ws: WebSocket) {
		const attachment = ws.deserializeAttachment() as Attachment | null
		return attachment ? this.sessions.get(attachment.sid) : undefined
	}

	private acceptWebSocket(attachment: Attachment | null) {
		const [client, server] = Object.values(new WebSocketPair())
		this.ctx.acceptWebSocket(server)
		if (attachment) server.serializeAttachment(attachment)
		return { server, response: new Response(null, { status: 101, webSocket: client }) }
	}

	private armTick() {
		if (this.tickArmed) return
		this.tickArmed = true
		this.ctx.storage.setAlarm(Date.now() + PING_INTERVAL_MS)
	}

	private saveRooms() {
		for (const [roomName, room] of this.rooms) {
			const json = JSON.stringify(room)
			if (this.savedRooms.get(roomName) === json) continue
			this.savedRooms.set(roomName, json)
			this.ctx.storage.put(ROOM_KEY_PREFIX + roomName, json)
				.catch((err) => console.error(`[hub] could not save room ${roomName}:`, err))
		}
		for (const roomName of this.savedRooms.keys()) {
			if (this.rooms.has(roomName)) continue
			this.savedRooms.delete(roomName)
			this.ctx.storage.delete(ROOM_KEY_PREFIX + roomName)
				.catch((err) => console.error(`[hub] could not delete room ${roomName}:`, err))
		}
	}
}

const worker: ExportedHandler<Env> = {
	fetch(request, env) {
		if (!new URL(request.url).pathname.startsWith('/socket.io/')) {
			return new Response('Not found', { status: 404 })
		}
		return env.SYNCER_HUB.get(env.SYNCER_HUB.idFromName('global')).fetch(request)
	},
}

export default worker
