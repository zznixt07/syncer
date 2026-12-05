import { attachSyncHandlers, CLEANUP_INTERVAL_MS, cleanupStaleRooms, RoomInfo } from '../sync'
import { EngineSession, generateId, MAX_PAYLOAD } from './engine'
import { SocketServer } from './socketio'

interface Env {
	SYNCER_HUB: DurableObjectNamespace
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

const acceptWebSocket = () => {
	const [client, server] = Object.values(new WebSocketPair())
	server.accept()
	return { server, response: new Response(null, { status: 101, webSocket: client }) }
}

// Every session and room lives in this one object's memory, as they did in the
// single Node process: list_rooms is global and a deploy or eviction resets it.
export class SyncerHub {
	private readonly sessions = new Map<string, EngineSession>()
	private readonly io = new SocketServer()
	private readonly rooms = new Map<string, RoomInfo>()

	constructor() {
		attachSyncHandlers(this.io, this.io, this.rooms)
		setInterval(() => cleanupStaleRooms(this.rooms), CLEANUP_INTERVAL_MS)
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
				const { server, response } = acceptWebSocket()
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
		const createClient = (session: EngineSession) =>
			this.io.createClient(session, () => this.sessions.delete(newSid))
		if (transport === 'polling') {
			const session = EngineSession.polling(newSid, createClient)
			this.sessions.set(newSid, session)
			return session.poll()
		}
		const { server, response } = acceptWebSocket()
		this.sessions.set(newSid, EngineSession.websocket(newSid, server, createClient))
		return response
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
