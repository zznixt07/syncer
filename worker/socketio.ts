import type { SyncEmitter, SyncIo, SyncRuntime, SyncSocket } from '../sync'
import { EngineListener, EngineSession, generateId, SocketState } from './engine'

const CONNECT_TIMEOUT_MS = 45_000

const enum PacketType {
	CONNECT = 0,
	DISCONNECT = 1,
	EVENT = 2,
	ACK = 3,
	CONNECT_ERROR = 4,
}

interface Packet {
	type: PacketType
	nsp: string
	id?: number
	data?: unknown
}

const isPayloadValid = (type: PacketType, payload: unknown) => {
	switch (type) {
		case PacketType.CONNECT:
			return typeof payload === 'object'
		case PacketType.DISCONNECT:
			return payload === undefined
		case PacketType.EVENT:
			return Array.isArray(payload) && payload.length > 0
		case PacketType.ACK:
			return Array.isArray(payload)
		case PacketType.CONNECT_ERROR:
			return typeof payload === 'string' || typeof payload === 'object'
	}
}

// socket.io-parser 4.0.5's decodeString, minus binary packets, which the
// clients never send. null is a protocol violation.
const decodePacket = (str: string): Packet | null => {
	const type = Number(str.charAt(0))
	if (!Number.isInteger(type) || type < PacketType.CONNECT || type > PacketType.CONNECT_ERROR) return null
	let rest = str.slice(1)
	let nsp = '/'
	if (rest.startsWith('/')) {
		const comma = rest.indexOf(',')
		nsp = comma === -1 ? rest : rest.slice(0, comma)
		rest = comma === -1 ? '' : rest.slice(comma + 1)
	}
	const digits = /^\d+/.exec(rest)?.[0]
	const id = digits === undefined ? undefined : Number(digits)
	rest = rest.slice(digits?.length ?? 0)
	if (!rest) return { type, nsp, id }
	let data: unknown
	try {
		data = JSON.parse(rest)
	} catch {
		return null
	}
	return isPayloadValid(type, data) ? { type, nsp, id, data } : null
}

const encodeMessage = ({ type, nsp, id, data }: Packet) =>
	`4${type}${nsp === '/' ? '' : `${nsp},`}${id ?? ''}${data == null ? '' : JSON.stringify(data)}`

const encodeEvent = (event: string, args: unknown[]) =>
	encodeMessage({ type: PacketType.EVENT, nsp: '/', data: [event, ...args] })

type Listener = (...args: any[]) => void

class Socket implements SyncSocket {
	readonly rooms = new Set<string>()
	private readonly listeners = new Map<string, Listener[]>()

	constructor(private readonly server: SocketServer, readonly session: EngineSession, readonly id: string) {}

	on(event: string, listener: Listener) {
		this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener])
	}

	emit(event: string, ...args: unknown[]) {
		this.session.send(encodeEvent(event, args))
	}

	to(roomName: string): SyncEmitter {
		return this.server.broadcaster(roomName, this)
	}

	join(roomName: string) {
		this.server.join(this, roomName)
	}

	leave(roomName: string) {
		this.server.leave(this, roomName)
	}

	// Like socket.io 4.5, any event name reaches its listeners, reserved ones included.
	dispatch([event, ...args]: unknown[], ackId?: number) {
		if (ackId !== undefined) args.push(this.ack(ackId))
		this.fire(String(event), args)
		this.server.onHandled()
	}

	close(reason: string) {
		this.fire('disconnecting', [reason])
		for (const roomName of [...this.rooms]) this.leave(roomName)
		this.server.forget(this)
		this.server.onHandled()
	}

	private fire(event: string, args: unknown[]) {
		for (const listener of this.listeners.get(event) ?? []) listener(...args)
	}

	private ack(id: number) {
		let sent = false
		return (...args: unknown[]) => {
			if (sent) return
			sent = true
			this.session.send(encodeMessage({ type: PacketType.ACK, nsp: '/', id, data: args }))
		}
	}
}

// The socket.io Client for one engine session: namespace "/" only.
class Client implements EngineListener {
	private socket: Socket | null
	private readonly connectTimer: ReturnType<typeof setTimeout> | null

	constructor(
		private readonly server: SocketServer,
		private readonly session: EngineSession,
		private readonly onClosed: () => void,
		restored: SocketState | null,
	) {
		this.socket = restored && server.restore(session, restored)
		this.connectTimer = this.socket ? null : setTimeout(() => {
			if (!this.socket) this.session.close('forced close')
		}, CONNECT_TIMEOUT_MS)
	}

	state(): SocketState | null {
		return this.socket && { id: this.socket.id, rooms: [...this.socket.rooms] }
	}

	onMessage(data: string) {
		const packet = decodePacket(data)
		if (!packet) return this.session.close('parse error')
		const socket = packet.nsp === '/' ? this.socket : null
		if (!socket && packet.type === PacketType.CONNECT) {
			if (packet.nsp !== '/') {
				return this.session.send(encodeMessage({
					type: PacketType.CONNECT_ERROR,
					nsp: packet.nsp,
					data: { message: 'Invalid namespace' },
				}))
			}
			clearTimeout(this.connectTimer)
			this.socket = this.server.connect(this.session)
			return
		}
		if (!socket || packet.type === PacketType.CONNECT || packet.type === PacketType.CONNECT_ERROR) {
			return this.session.close('forced close')
		}
		if (packet.type === PacketType.EVENT) {
			socket.dispatch(packet.data as unknown[] ?? [], packet.id)
		} else if (packet.type === PacketType.DISCONNECT) {
			this.socket = null
			socket.close('client namespace disconnect')
		}
	}

	onClose(reason: string) {
		clearTimeout(this.connectTimer)
		const socket = this.socket
		this.socket = null
		socket?.close(reason)
		this.onClosed()
	}
}

export class SocketServer implements SyncIo, SyncRuntime {
	private readonly connectionListeners: ((socket: SyncSocket) => void)[] = []
	private readonly sockets = new Map<string, Socket>()
	private readonly members = new Map<string, Set<Socket>>()

	// Called after the room handlers ran for a packet or a disconnect: the only
	// moments the rooms they share can have changed.
	constructor(readonly onHandled: () => void) {}

	on(_event: 'connection', listener: (socket: SyncSocket) => void) {
		this.connectionListeners.push(listener)
	}

	to(roomName: string): SyncEmitter {
		return this.broadcaster(roomName, null)
	}

	getRoomUserCount = (roomName: string) => this.members.get(roomName)?.size ?? 0

	roomCountFor = (socketId: string) => this.sockets.get(socketId)?.rooms.size ?? 0

	createOwnerToken = () =>
		Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, '0')).join('')

	has(socketId: string) {
		return this.sockets.has(socketId)
	}

	createClient(session: EngineSession, onClosed: () => void, restored: SocketState | null): EngineListener {
		return new Client(this, session, onClosed, restored)
	}

	connect(session: EngineSession) {
		const socket = this.restore(session, { id: generateId(), rooms: [] })
		socket.join(socket.id)
		session.send(encodeMessage({ type: PacketType.CONNECT, nsp: '/', data: { sid: socket.id } }))
		return socket
	}

	// Also rebuilds a socket from a hibernated websocket: same id and rooms,
	// and no CONNECT packet, since the client already has one.
	restore(session: EngineSession, { id, rooms }: SocketState) {
		const socket = new Socket(this, session, id)
		this.sockets.set(id, socket)
		for (const roomName of rooms) socket.join(roomName)
		for (const listener of this.connectionListeners) listener(socket)
		return socket
	}

	broadcaster(roomName: string, except: Socket | null): SyncEmitter {
		return {
			emit: (event: string, ...args: unknown[]) => {
				const packet = encodeEvent(event, args)
				for (const socket of this.members.get(roomName) ?? []) {
					if (socket !== except) socket.session.send(packet)
				}
			},
		}
	}

	join(socket: Socket, roomName: string) {
		socket.rooms.add(roomName)
		const members = this.members.get(roomName) ?? new Set()
		members.add(socket)
		this.members.set(roomName, members)
	}

	leave(socket: Socket, roomName: string) {
		socket.rooms.delete(roomName)
		const members = this.members.get(roomName)
		members?.delete(socket)
		if (members?.size === 0) this.members.delete(roomName)
	}

	forget(socket: Socket) {
		this.sockets.delete(socket.id)
	}
}
