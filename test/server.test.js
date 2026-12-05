const { after, before, test } = require('node:test')
const assert = require('node:assert/strict')
const { io: connect } = require('socket.io-client')
const { cleanupStaleRooms, createSyncServer, isPlaybackEnvelopeV2 } = require('../dist/index.js')

let syncServer
let address
const clients = []
const runId = Date.now().toString(36)
// Rooms outlive a run on a persistent server, so names must not repeat.
const unique = (name) => `${name}-${runId}`

const openClient = async (options = { transports: ['websocket'] }) => {
	const socket = connect(address, {
		forceNew: true,
		reconnection: false,
		...options,
	})
	clients.push(socket)
	await new Promise((resolve, reject) => {
		socket.once('connect', resolve)
		socket.once('connect_error', reject)
	})
	return socket
}

const emitAck = (socket, event, data) =>
	new Promise((resolve) => socket.emit(event, data, resolve))

const once = (socket, event) =>
	new Promise((resolve) => socket.once(event, resolve))

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const userCountReaches = (socket, userCount) => new Promise((resolve) => {
	const listener = (event) => {
		if (event.userCount !== userCount) return
		socket.off('room_user_count', listener)
		resolve(event)
	}
	socket.on('room_user_count', listener)
})

const upgraded = (socket) => socket.io.engine.transport.name === 'websocket'
	? Promise.resolve()
	: new Promise((resolve) => socket.io.engine.once('upgrade', resolve))

const listRoomNames = async (socket) =>
	(await new Promise((resolve) => socket.emit('list_rooms', resolve))).data.rooms

const envelope = (overrides = {}) => ({
	version: 2,
	capturedAtMs: 1000,
	source: { platform: 'desktop', adapter: 'html', service: 'web' },
	media: { canonicalId: 'fixture:one', url: 'https://fixture.test/one', isLive: false },
	playback: { state: 'play', positionMs: 12_500, rate: 1 },
	capabilities: { canPlay: true, canPause: true, canSeek: true, canSetRate: true, canLoadMedia: true },
	...overrides,
})

before(async () => {
	if (process.env.SYNCER_URL) {
		address = process.env.SYNCER_URL
		return
	}
	syncServer = createSyncServer()
	await new Promise((resolve) => syncServer.httpServer.listen(0, '127.0.0.1', resolve))
	const port = syncServer.httpServer.address().port
	address = `http://127.0.0.1:${port}`
})

after(async () => {
	clients.forEach((socket) => socket.disconnect())
	if (syncServer) await new Promise((resolve) => syncServer.io.close(resolve))
})

test('validates all required protocol-v2 sections', () => {
	assert.equal(isPlaybackEnvelopeV2(envelope()), true)
	assert.equal(isPlaybackEnvelopeV2({ ...envelope(), playback: { state: 'play', rate: 1 } }), false)
	assert.equal(isPlaybackEnvelopeV2({ ...envelope(), capabilities: { canPlay: true } }), false)
	assert.equal(isPlaybackEnvelopeV2({ ...envelope(), version: 1 }), false)
})

test('seeds stream and playback replay from a browser host create snapshot', async () => {
	const host = await openClient()
	const initial = envelope({
		capturedAtMs: 1500,
		media: { canonicalId: 'youtube:seed', url: 'https://www.youtube.com/watch?v=seed', isLive: false },
	})
	const roomName = unique('seeded-room')
	const created = await emitAck(host, 'create_room', {
		roomName,
		data: { ...initial, ownerToken: 'stale-presented-token' },
	})
	assert.equal(created.success, true)

	const guest = await openClient()
	const order = []
	guest.on('stream_change', (event) => order.push(['stream', event]))
	guest.on('media_event', (event) => order.push(['media', event]))
	await emitAck(guest, 'join_room', { roomName, data: {} })
	await new Promise((resolve) => setTimeout(resolve, 30))

	assert.deepEqual(order.map(([kind]) => kind), ['stream', 'media'])
	assert.equal(order[0][1].data.media.url, initial.media.url)
	assert.equal(order[0][1].data.sequence, 1)
	assert.equal(order[1][1].data.sequence, 2)
	assert.equal('ownerToken' in order[0][1].data, false)
})

test('rejects legacy flat payloads without assigning sequence or storing snapshots', async () => {
	const host = await openClient()
	const roomName = unique('legacy')
	const created = await emitAck(host, 'create_room', { roomName, data: {} })
	assert.equal(created.success, true)

	const firstGuest = await openClient()
	await emitAck(firstGuest, 'join_room', { roomName, data: {} })
	let received = false
	firstGuest.once('media_event', () => { received = true })
	host.emit('media_event', {
		roomName,
		data: { timestamp: 12.5, tms: 1000, mediaState: 'play', playbackRate: 1 },
	})
	await sleep(30)
	assert.equal(received, false)

	const lateGuest = await openClient()
	let replayed = false
	lateGuest.on('media_event', () => { replayed = true })
	await emitAck(lateGuest, 'join_room', { roomName, data: {} })
	await sleep(30)
	assert.equal(replayed, false, 'a rejected payload must not be stored for replay')

	const relayed = once(firstGuest, 'media_event')
	host.emit('media_event', { roomName, data: envelope() })
	assert.equal((await relayed).data.sequence, 1, 'a rejected payload must not consume a sequence')
})

test('preserves v2 fields, assigns sequence, and replays stream before playback', async () => {
	const host = await openClient()
	const roomName = unique('v2-room')
	await emitAck(host, 'create_room', { roomName, data: {} })

	host.emit('stream_change', {
		roomName,
		data: envelope({
			sequence: 999,
			capturedAtMs: 2000,
			source: { platform: 'android', adapter: 'media-session' },
			media: { canonicalId: 'track:1', isLive: false },
			playback: { state: 'pause', positionMs: 0, rate: 1 },
			capabilities: { canPlay: true, canPause: true, canSeek: true, canSetRate: false, canLoadMedia: false },
		}),
	})
	host.emit('media_event', {
		roomName,
		data: envelope({
			capturedAtMs: 2100,
			source: { platform: 'android', adapter: 'media-session' },
			media: { canonicalId: 'track:1', isLive: false },
			playback: { state: 'play', positionMs: 500, rate: 1 },
			capabilities: { canPlay: true, canPause: true, canSeek: true, canSetRate: false, canLoadMedia: false },
		}),
	})

	const guest = await openClient()
	const order = []
	guest.on('stream_change', (event) => order.push(['stream', event]))
	guest.on('media_event', (event) => order.push(['media', event]))
	await emitAck(guest, 'join_room', { roomName, data: {} })
	await new Promise((resolve) => setTimeout(resolve, 30))
	assert.deepEqual(order.map(([kind]) => kind), ['stream', 'media'])
	assert.equal(order[0][1].data.sequence, 1)
	assert.equal(order[1][1].data.sequence, 2)
	assert.equal(order[1][1].data.version, 2)
})

test('removes only rooms whose disconnected owner is stale', () => {
	const rooms = new Map([
		['stale', { id: null, ownerToken: 'a', disconnectedAt: 100, nextSequence: 1, latestMediaEvent: null, latestStreamChange: null }],
		['recent', { id: null, ownerToken: 'b', disconnectedAt: 950, nextSequence: 1, latestMediaEvent: null, latestStreamChange: null }],
		['active', { id: 'socket', ownerToken: 'c', disconnectedAt: null, nextSequence: 1, latestMediaEvent: null, latestStreamChange: null }],
	])
	cleanupStaleRooms(rooms, 1000, 500)
	assert.deepEqual([...rooms.keys()], ['recent', 'active'])
})

test('rejects guest playback events and supports owner token reclaim', async () => {
	const host = await openClient()
	const roomName = unique('owned')
	const created = await emitAck(host, 'create_room', { roomName, data: {} })
	const token = created.data.ownerToken
	const guest = await openClient()
	await emitAck(guest, 'join_room', { roomName, data: {} })

	let hostReceived = false
	host.once('media_event', () => { hostReceived = true })
	guest.emit('media_event', {
		roomName,
		data: envelope({ playback: { state: 'play', positionMs: 99_000, rate: 1 } }),
	})
	await sleep(20)
	assert.equal(hostReceived, false)

	await emitAck(host, 'leave_room', { roomName })
	const reclaimed = await emitAck(host, 'join_room', {
		roomName,
		data: { ownerToken: token },
	})
	assert.equal(reclaimed.success, true)
	assert.equal(reclaimed.data.isOwner, true)
	const relayed = once(guest, 'media_event')
	host.emit('media_event', { roomName, data: envelope() })
	assert.equal((await relayed).data.sequence, 1, 'the reclaimed host publishes as owner')
})

test('leaves a whitespace-padded room and can join another room afterward', async () => {
	const firstHost = await openClient()
	const secondHost = await openClient()
	const paddedRoom = unique('padded-room')
	const nextRoom = unique('next-room')
	const createdFirst = await emitAck(firstHost, 'create_room', { roomName: `  ${paddedRoom}  `, data: {} })
	const createdSecond = await emitAck(secondHost, 'create_room', { roomName: nextRoom, data: {} })
	assert.equal(createdFirst.success, true)
	assert.equal(createdSecond.success, true)
	const listed = await listRoomNames(firstHost)
	assert.equal(listed.includes(paddedRoom), true)
	assert.equal(listed.includes(`  ${paddedRoom}  `), false)

	const left = await emitAck(firstHost, 'leave_room', { roomName: `  ${paddedRoom}  ` })
	assert.equal(left.success, true)

	const joined = await emitAck(firstHost, 'join_room', { roomName: nextRoom, data: {} })
	assert.equal(joined.success, true)
})

/*
Room state lives in this process's memory, so a handler that throws does not
cost one packet — pm2 restarts and every room, for every user, is gone. That is
what happened in production: a browser emitted media_event with roomName null.
These tests are about survival, not about what the server answers.
*/
test('survives malformed packets from a hostile client', async () => {
	const attacker = await openClient()
	const junk = [
		['media_event', { roomName: null, data: envelope() }],
		['media_event', { roomName: 42, data: envelope() }],
		['media_event', undefined],
		['media_event', { data: envelope() }],
		['stream_change', { roomName: null, data: envelope() }],
		['stream_change', undefined],
		['sync_room_data', undefined],
		['sync_room_data', { roomName: null }],
		['leave_room', undefined],
		['create_room', undefined],
		['join_room', undefined],
	]
	for (const [event, payload] of junk) attacker.emit(event, payload)

	// Handlers that ack are reached with ack === undefined when no callback is
	// passed, which used to be a TypeError of its own.
	attacker.emit('create_room', { roomName: 'no-ack-room' })
	attacker.emit('join_room', { roomName: 'no-ack-room', data: {} })
	attacker.emit('leave_room', { roomName: 'no-ack-room' })
	attacker.emit('list_rooms')
	attacker.emit('time_sync', {})

	await new Promise((resolve) => setTimeout(resolve, 50))
	assert.equal(attacker.connected, true, 'the hostile client should not have been dropped')

	// The point of all of the above: the server is still serving everyone else.
	const host = await openClient()
	const roomName = unique('still-alive')
	const created = await emitAck(host, 'create_room', { roomName, data: {} })
	assert.equal(created.success, true)
	const guest = await openClient()
	await emitAck(guest, 'join_room', { roomName, data: {} })
	const relayed = once(guest, 'media_event')
	host.emit('media_event', { roomName, data: envelope({ capturedAtMs: 4000 }) })
	assert.equal((await relayed).data.playback.positionMs, 12_500)
})

test('lists public rooms with live user counts', async () => {
	const client = await openClient()
	const result = await new Promise((resolve) => client.emit('list_rooms', resolve))
	assert.equal(result.success, true)
	assert.ok(result.data.rooms.includes(unique('legacy')))
	assert.ok(result.data.roomUserCounts.some((room) => room.roomName === unique('v2-room')))
})

test('serves default-transport clients across the polling to websocket upgrade', async () => {
	const host = await openClient({})
	const guest = await openClient({})
	const roomName = unique('upgrade-room')
	const created = await emitAck(host, 'create_room', { roomName, data: {} })
	assert.equal(created.success, true)
	await Promise.all([upgraded(host), upgraded(guest)])
	assert.equal(host.io.engine.transport.name, 'websocket')

	const joined = await emitAck(guest, 'join_room', { roomName, data: {} })
	assert.equal(joined.data.userCount, 2)
	const relayed = once(guest, 'media_event')
	host.emit('media_event', { roomName, data: envelope() })
	assert.equal((await relayed).data.sequence, 1)
})

test('serves polling-only clients end to end', async () => {
	const host = await openClient({ transports: ['polling'], upgrade: false })
	const guest = await openClient({ transports: ['polling'], upgrade: false })
	const roomName = unique('polling-room')
	const created = await emitAck(host, 'create_room', { roomName, data: {} })
	assert.equal(created.success, true)

	const hostSeesGuest = userCountReaches(host, 2)
	const joined = await emitAck(guest, 'join_room', { roomName, data: {} })
	assert.equal(joined.data.userCount, 2)
	await hostSeesGuest

	const relayed = once(guest, 'media_event')
	host.emit('media_event', { roomName, data: envelope() })
	assert.equal((await relayed).data.sequence, 1)
	const { serverTime } = await emitAck(guest, 'time_sync', {})
	assert.ok(Number.isFinite(serverTime))
	assert.equal(host.io.engine.transport.name, 'polling')
	assert.equal(guest.io.engine.transport.name, 'polling')
})

test('answers engine.io handshakes, preflights and bad requests like socket.io', async () => {
	const endpoint = `${address}/socket.io/?EIO=4&transport=polling`
	const preflight = await fetch(endpoint, {
		method: 'OPTIONS',
		headers: {
			Origin: 'https://example.test',
			'Access-Control-Request-Method': 'POST',
			'Access-Control-Request-Headers': 'content-type',
		},
	})
	assert.equal(preflight.status, 204)
	assert.equal(preflight.headers.get('access-control-allow-origin'), '*')
	assert.equal(preflight.headers.get('access-control-allow-headers'), 'content-type')

	const handshake = await fetch(endpoint, { headers: { Origin: 'https://example.test' } })
	assert.equal(handshake.status, 200)
	assert.equal(handshake.headers.get('access-control-allow-origin'), '*')
	const open = await handshake.text()
	assert.equal(open[0], '0')
	const { sid, ...settings } = JSON.parse(open.slice(1))
	assert.equal(typeof sid, 'string')
	assert.deepEqual(settings, { upgrades: ['websocket'], pingInterval: 25000, pingTimeout: 20000, maxPayload: 1000000 })

	const closed = await fetch(`${endpoint}&sid=${sid}`, { method: 'POST', body: '1' })
	assert.equal(await closed.text(), 'ok')

	const oldProtocol = await fetch(`${address}/socket.io/?EIO=3&transport=polling`)
	assert.equal(oldProtocol.status, 400)
	assert.deepEqual(await oldProtocol.json(), { code: 5, message: 'Unsupported protocol version' })
	const unknownSession = await fetch(`${endpoint}&sid=${sid}`)
	assert.equal(unknownSession.status, 400)
	assert.deepEqual(await unknownSession.json(), { code: 1, message: 'Session ID unknown' })
	const unknownTransport = await fetch(`${address}/socket.io/?EIO=4&transport=carrier-pigeon`)
	assert.deepEqual(await unknownTransport.json(), { code: 0, message: 'Transport unknown' })
})
