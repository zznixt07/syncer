import type {
	ClientToServerEvents,
	IRoomAndData,
	PlaybackPayload,
	ServerToClientEvents,
} from './typings/socketio'

export interface RoomInfo {
	id: string | null
	ownerToken: string
	disconnectedAt: number | null
	nextSequence: number
	latestMediaEvent: IRoomAndData | null
	latestStreamChange: IRoomAndData | null
}

export interface SyncEmitter {
	emit<E extends keyof ServerToClientEvents>(event: E, ...args: Parameters<ServerToClientEvents[E]>): unknown
}

export interface SyncSocket extends SyncEmitter {
	readonly id: string
	readonly rooms: ReadonlySet<string>
	join(roomName: string): unknown
	leave(roomName: string): unknown
	to(roomName: string): SyncEmitter
	on<E extends keyof ClientToServerEvents>(event: E, listener: ClientToServerEvents[E]): unknown
	on(event: 'disconnecting', listener: () => void): unknown
}

export interface SyncIo {
	on(event: 'connection', listener: (socket: SyncSocket) => void): unknown
	to(roomName: string): SyncEmitter
}

// What the room handlers need from the host that a Socket.IO-shaped API does
// not offer portably. Called detached, so implementations must not rely on `this`.
export interface SyncRuntime {
	getRoomUserCount: (roomName: string) => number
	// Every socket is in a room named after itself, so >1 means it has joined
	// something. Zero for a socket that is mid-disconnect.
	roomCountFor: (socketId: string) => number
	createOwnerToken: () => string
}

const MAX_ROOM_AGE_MS = 86400 * 3 * 1000
export const CLEANUP_INTERVAL_MS = 60 * 60 * 1000

export const cleanupStaleRooms = (
	rooms: Map<string, RoomInfo>,
	now = Date.now(),
	maxAgeMs = MAX_ROOM_AGE_MS,
) => {
	for (const [roomName, room] of rooms) {
		if (room.disconnectedAt && now - room.disconnectedAt > maxAgeMs) rooms.delete(roomName)
	}
}

const PLAYBACK_STATES = new Set(['play', 'pause', 'buffer', 'ended'])
const PLATFORMS = new Set(['desktop', 'android', 'ios'])
const ADAPTERS = new Set(['html', 'media-session', 'youtube', 'spotify'])

// Socket payloads come from untrusted clients at runtime, regardless of the
// TypeScript event contract. Treat an absent or non-string room name as an
// invalid (empty) name instead of allowing it to crash the socket handler.
const normalizeRoomName = (roomName: unknown): string =>
	typeof roomName === 'string' ? roomName.trim() : ''

export const isPlaybackEnvelopeV2 = (payload: unknown): payload is PlaybackPayload => {
	if (!payload || typeof payload !== 'object') return false
	const data = payload as Record<string, any>
	const capabilities = data.capabilities
	return data.version === 2 &&
		Number.isFinite(data.capturedAtMs) &&
		data.source && PLATFORMS.has(data.source.platform) && ADAPTERS.has(data.source.adapter) &&
		data.media && typeof data.media.isLive === 'boolean' &&
		data.playback && PLAYBACK_STATES.has(data.playback.state) &&
		Number.isFinite(data.playback.positionMs) && Number.isFinite(data.playback.rate) &&
		capabilities &&
		['canPlay', 'canPause', 'canSeek', 'canSetRate', 'canLoadMedia']
			.every((key) => typeof capabilities[key] === 'boolean')
}

/*
Room state lives in this process's memory, so an uncaught throw in any handler
does not just drop one packet — pm2 restarts the process and every room, for
every user, is gone. One malformed emit from one browser must never cost that.
Handlers are wrapped rather than individually hardened so the guarantee holds
for handlers added later too.
*/
const safeHandler = <A extends unknown[]>(
	event: string,
	socket: { id: string },
	handler: (...args: A) => void,
) => (...args: A) => {
	try {
		handler(...args)
	} catch (err) {
		console.error(`[${event}] dropped a packet from ${socket.id}:`, err)
	}
}

// A client that sends no callback still reaches the handler, where ack would be
// undefined. Nothing can be answered, so nothing should be mutated either.
const hasAck = (ack: unknown): ack is (...args: any[]) => void => typeof ack === 'function'

const decoratePayload = (room: RoomInfo, payload: PlaybackPayload): PlaybackPayload => {
	const sequence = room.nextSequence++
	return {
		...payload,
		sequence,
	}
}

export const attachSyncHandlers = (
	io: SyncIo,
	{ getRoomUserCount, roomCountFor, createOwnerToken }: SyncRuntime,
	rooms: Map<string, RoomInfo>,
) => {
	const notifyRoomUserCount = (roomName: string) => {
		io.to(roomName).emit('room_user_count', {
			roomName,
			userCount: getRoomUserCount(roomName),
		})
	}

	const requestMediaEvent = (ownerSocketId: string) => {
		io.to(ownerSocketId).emit('sync_room_data', {})
	}

	const replaySnapshot = (socket: SyncSocket, room: RoomInfo) => {
		if (room.latestStreamChange) socket.emit('stream_change', room.latestStreamChange)
		if (room.latestMediaEvent) socket.emit('media_event', room.latestMediaEvent)
		return !!(room.latestStreamChange || room.latestMediaEvent)
	}

	io.on('connection', (socket) => {
		socket.on('time_sync', safeHandler('time_sync', socket, (_, ack) => {
			if (!hasAck(ack)) return
			ack({ serverTime: Date.now() })
		}))

		socket.on('create_room', safeHandler('create_room', socket, (roomInfo, ack) => {
			if (!hasAck(ack)) return
			if (roomCountFor(socket.id) > 1) {
				return ack({ success: false, data: { message: 'Leave current room first.' } })
			}
			const roomName = normalizeRoomName(roomInfo?.roomName)
			if (!roomName) {
				return ack({ success: false, data: { message: 'Room name must be at least 1 character long.' } })
			}
			if (rooms.has(roomName)) {
				return ack({ success: false, data: { message: 'Room already exists.' } })
			}

			const ownerToken = createOwnerToken()
			socket.join(roomName)
			const room: RoomInfo = {
				id: socket.id,
				ownerToken,
				disconnectedAt: null,
				nextSequence: 1,
				latestMediaEvent: null,
				latestStreamChange: null,
			}
			rooms.set(roomName, room)

			// Browser hosts include their current v2 snapshot while creating a
			// room. Seed replay immediately so the first guest can navigate even
			// if the host runtime is suspended before a later state request.
			const { ownerToken: _presentedToken, ...initialPayload } = roomInfo?.data ?? {}
			if (isPlaybackEnvelopeV2(initialPayload)) {
				room.latestStreamChange = {
					roomName,
					data: decoratePayload(room, initialPayload),
				}
				room.latestMediaEvent = {
					roomName,
					data: decoratePayload(room, initialPayload),
				}
			}
			ack({
				success: true,
				data: {
					message: 'Room created successfully.',
					ownerToken,
					userCount: getRoomUserCount(roomName),
				},
			})
			notifyRoomUserCount(roomName)
		}))

		socket.on('media_event', safeHandler('media_event', socket, (incoming) => {
			const roomName = normalizeRoomName(incoming?.roomName)
			const room = rooms.get(roomName)
			if (!room || socket.id !== room.id || !socket.rooms.has(roomName) ||
				!isPlaybackEnvelopeV2(incoming?.data)) return
			const event = {
				roomName,
				data: decoratePayload(room, incoming.data),
			}
			room.latestMediaEvent = event
			socket.to(roomName).emit('media_event', event)
		}))

		socket.on('stream_change', safeHandler('stream_change', socket, (incoming) => {
			const roomName = normalizeRoomName(incoming?.roomName)
			const room = rooms.get(roomName)
			if (!room || socket.id !== room.id || !socket.rooms.has(roomName) ||
				!isPlaybackEnvelopeV2(incoming?.data)) return
			const event = {
				roomName,
				data: decoratePayload(room, incoming.data),
			}
			room.latestStreamChange = event
			socket.to(roomName).emit('stream_change', event)
		}))

		socket.on('join_room', safeHandler('join_room', socket, (targetRoom, ack) => {
			if (!hasAck(ack)) return
			if (roomCountFor(socket.id) > 1) {
				return ack({ success: false, data: { message: 'Leave current room first.' } })
			}
			const roomName = normalizeRoomName(targetRoom?.roomName)
			const room = rooms.get(roomName)
			if (!room) return ack({ success: false, data: { message: 'Room does not exist.' } })
			if (socket.rooms.has(roomName)) {
				return ack({ success: false, data: { message: 'Room already connected.' } })
			}

			const reclaiming = targetRoom?.data?.ownerToken === room.ownerToken
			if (reclaiming) {
				room.id = socket.id
				room.disconnectedAt = null
			}
			socket.join(roomName)
			ack({
				success: true,
				data: {
					message: reclaiming ? 'Room reclaimed.' : 'Room joined successfully.',
					isOwner: reclaiming,
					userCount: getRoomUserCount(roomName),
				},
			})
			notifyRoomUserCount(roomName)

			if (reclaiming) {
				requestMediaEvent(socket.id)
			} else if (!replaySnapshot(socket, room) && room.id) {
				requestMediaEvent(room.id)
			}
		}))

		socket.on('sync_room_data', safeHandler('sync_room_data', socket, (payload) => {
			const room = rooms.get(normalizeRoomName(payload?.roomName))
			if (room?.id) requestMediaEvent(room.id)
		}))

		socket.on('list_rooms', safeHandler('list_rooms', socket, (ack) => {
			if (!hasAck(ack)) return
			const roomNames = Array.from(rooms.keys())
			ack({
				success: true,
				data: {
					rooms: roomNames,
					roomUserCounts: roomNames.map((roomName) => ({
						roomName,
						userCount: getRoomUserCount(roomName),
						isOwner: rooms.get(roomName)?.id === socket.id,
					})),
				},
			})
		}))

		socket.on('leave_room', safeHandler('leave_room', socket, (payload, ack) => {
			if (!hasAck(ack)) return
			const roomName = normalizeRoomName(payload?.roomName)
			const room = rooms.get(roomName)
			if (!room) return ack({ success: false, data: { message: 'Room does not exist.' } })
			if (!socket.rooms.has(roomName)) {
				return ack({ success: false, data: { message: 'Room not connected.' } })
			}
			const isOwner = socket.id === room.id
			socket.leave(roomName)
			if (isOwner) {
				room.id = null
				room.disconnectedAt = Date.now()
			}
			ack({
				success: true,
				data: {
					isOwner,
					message: 'Room left successfully.',
					userCount: getRoomUserCount(roomName),
				},
			})
			notifyRoomUserCount(roomName)
		}))

		socket.on('disconnecting', safeHandler('disconnecting', socket, () => {
			const connectedRooms = Array.from(socket.rooms).filter((name) => name !== socket.id && rooms.has(name))
			for (const room of rooms.values()) {
				if (room.id === socket.id) {
					room.id = null
					room.disconnectedAt = Date.now()
				}
			}
			setTimeout(() => connectedRooms.forEach(notifyRoomUserCount), 0)
		}))
	})
}
