import { createServer, Server as HttpServer } from 'http'
import { Server } from 'socket.io'
import express, { Express } from 'express'
import { randomBytes } from 'crypto'
import {
	ClientToServerEvents,
	InterServerEvents,
	ServerToClientEvents,
	SocketData,
} from 'typings/socketio'
import { attachSyncHandlers, CLEANUP_INTERVAL_MS, cleanupStaleRooms, RoomInfo } from './sync'
import 'dotenv/config'

export { cleanupStaleRooms, isPlaybackEnvelopeV2 } from './sync'
export type { RoomInfo } from './sync'

export interface SyncServer {
	httpServer: HttpServer
	io: Server<
		ClientToServerEvents,
		ServerToClientEvents,
		InterServerEvents,
		SocketData
	>
	rooms: Map<string, RoomInfo>
}

export const createSyncServer = (app: Express = express()): SyncServer => {
	const httpServer = createServer(app)
	const io = new Server<
		ClientToServerEvents,
		ServerToClientEvents,
		InterServerEvents,
		SocketData
	>(httpServer, {
		serveClient: false,
		cors: { origin: '*' },
	})
	const rooms: Map<string, RoomInfo> = new Map()

	attachSyncHandlers(io, {
		getRoomUserCount: (roomName) => io.of('/').adapter.rooms.get(roomName)?.size ?? 0,
		roomCountFor: (socketId) => io.of('/').adapter.sids.get(socketId)?.size ?? 0,
		createOwnerToken: () => randomBytes(16).toString('hex'),
	}, rooms)

	const cleanupTimer = setInterval(() => {
		cleanupStaleRooms(rooms)
	}, CLEANUP_INTERVAL_MS)
	cleanupTimer.unref()

	return { httpServer, io, rooms }
}

export const app = express()

if (require.main === module) {
	/*
	Letting a process die on an unexpected throw is usually right. Not here:
	every room lives in this process's memory, so the restart costs every user
	their session. safeHandler is the real guard; this is what catches whatever
	it does not cover, and the log line is how we find out about it.
	*/
	process.on('uncaughtException', (err) => {
		console.error('uncaughtException (server kept running):', err)
	})
	process.on('unhandledRejection', (err) => {
		console.error('unhandledRejection (server kept running):', err)
	})

	const { httpServer } = createSyncServer(app)
	const port = Number.parseInt(process.env.PORT || '3000', 10)
	httpServer.listen(port, () => {
		console.log(`Syncer HTTP/WebSocket server listening on port ${port}`)
	})
}
