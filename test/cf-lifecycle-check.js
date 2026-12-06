// Local-only: drives the Durable Object through a real hibernation and a full
// `wrangler dev` restart, which a deployed SYNCER_URL cannot be made to do.
// Usage: node test/cf-lifecycle-check.js   (takes about three minutes)
const { spawn, execSync } = require('node:child_process')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { io: connect } = require('socket.io-client')

const port = 8822
const address = `http://127.0.0.1:${port}`
const persistDir = fs.mkdtempSync(path.join(os.tmpdir(), 'syncer-cf-'))
const roomName = `lifecycle-${Date.now().toString(36)}`
const clients = []
let server
let wakesWithSockets = 0
let starts = 0

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const log = (message) => console.log(`[${new Date().toISOString().slice(11, 19)}] ${message}`)

const until = async (predicate, ms, what) => {
	const deadline = Date.now() + ms
	while (!predicate()) {
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
		await sleep(250)
	}
}

const startServer = async () => {
	server = spawn('npx', [
		'wrangler', 'dev', '--port', String(port), '--persist-to', persistDir, '--var', 'LOG_WAKES:1',
	], { cwd: path.join(__dirname, '..'), shell: true, detached: process.platform !== 'win32' })
	const onOutput = (chunk) => {
		if (process.env.WRANGLER_LOG) fs.appendFileSync(process.env.WRANGLER_LOG, chunk)
		for (const [, count] of String(chunk).matchAll(/\[hub\] started with (\d+) websocket sessions/g)) {
			starts++
			if (Number(count) > 0) wakesWithSockets++
		}
	}
	server.stdout.on('data', onOutput)
	server.stderr.on('data', onOutput)
	// An EIO=3 handshake reaches the object without opening a session, which
	// would keep it awake until the session timed out.
	const deadline = Date.now() + 60_000
	for (;;) {
		try {
			if ((await fetch(`${address}/socket.io/?EIO=3&transport=polling`)).status === 400) return
		} catch {}
		if (Date.now() > deadline) throw new Error('wrangler dev did not start')
		await sleep(500)
	}
}

const stopServer = async () => {
	if (process.platform === 'win32') execSync(`taskkill /pid ${server.pid} /T /F`, { stdio: 'ignore' })
	else process.kill(-server.pid, 'SIGKILL')
	for (;;) {
		try {
			await fetch(`${address}/socket.io/?EIO=4&transport=polling`)
		} catch {
			return
		}
		await sleep(250)
	}
}

const openClient = async (options = { transports: ['websocket'] }) => {
	const socket = connect(address, { forceNew: true, reconnection: false, ...options })
	clients.push(socket)
	await new Promise((resolve, reject) => {
		socket.once('connect', resolve)
		socket.once('connect_error', reject)
	})
	return socket
}

const emitAck = (socket, event, data) => new Promise((resolve) => socket.emit(event, data, resolve))
const once = (socket, event) => new Promise((resolve) => socket.once(event, resolve))
const userCountReaches = (socket, userCount) => new Promise((resolve) => {
	const listener = (event) => {
		if (event.userCount !== userCount) return
		socket.off('room_user_count', listener)
		resolve(event)
	}
	socket.on('room_user_count', listener)
})
const roomEntry = async (socket) =>
	(await new Promise((resolve) => socket.emit('list_rooms', resolve)))
		.data.roomUserCounts.find((room) => room.roomName === roomName)

const envelope = (positionMs) => ({
	version: 2,
	capturedAtMs: Date.now(),
	source: { platform: 'desktop', adapter: 'html' },
	media: { canonicalId: 'fixture:lifecycle', isLive: false },
	playback: { state: 'play', positionMs, rate: 1 },
	capabilities: { canPlay: true, canPause: true, canSeek: true, canSetRate: true, canLoadMedia: true },
})

const publish = async (owner, guest, positionMs) => {
	const relayed = once(guest, 'media_event')
	owner.emit('media_event', { roomName, data: envelope(positionMs) })
	return (await relayed).data.sequence
}

// Never answers pings, so only the alarm's liveness check can remove it.
const openSilentSocket = () => new Promise((resolve) => {
	const ws = new WebSocket(`ws://127.0.0.1:${port}/socket.io/?EIO=4&transport=websocket`)
	const silent = { pingedAt: 0, closedAt: 0 }
	ws.onmessage = ({ data }) => {
		if (data === '2') {
			silent.pingedAt ||= Date.now()
		} else if (data.startsWith('0')) {
			ws.send('40')
		} else if (data.startsWith('40')) {
			resolve(silent)
		}
	}
	ws.onclose = () => { silent.closedAt = Date.now() }
})

const hibernation = async () => {
	const owner = await openClient()
	const guest = await openClient()
	const ownerId = owner.id
	const created = await emitAck(owner, 'create_room', { roomName, data: {} })
	assert.equal(created.success, true)
	await emitAck(guest, 'join_room', { roomName, data: {} })
	assert.equal(await publish(owner, guest, 1000), 1)
	const silent = await openSilentSocket()

	const wakesBefore = wakesWithSockets
	await until(() => wakesWithSockets > wakesBefore, 60_000, 'a wake from hibernation with live websockets')
	log(`object woke from hibernation (${wakesWithSockets - wakesBefore} wake(s) with sockets attached)`)

	assert.equal(owner.connected && guest.connected, true, 'websocket clients stay connected across the wake')
	assert.equal(owner.id, ownerId)
	assert.equal(await publish(owner, guest, 2000), 2, 'the owner still owns the room after the wake')
	assert.equal((await roomEntry(owner)).isOwner, true)

	const latecomer = await openClient()
	const replayed = once(latecomer, 'media_event')
	const guestSeesLatecomer = userCountReaches(guest, 3)
	const joined = await emitAck(latecomer, 'join_room', { roomName, data: {} })
	assert.equal(joined.data.userCount, 3, 'owner and guest are still members')
	assert.equal((await replayed).data.sequence, 2)
	await guestSeesLatecomer
	log('ownership, membership, socket.to and io.to broadcasts survived hibernation')

	await until(() => silent.closedAt, 80_000, 'the silent socket to be reaped')
	const unanswered = silent.closedAt - silent.pingedAt
	log(`pong-less websocket reaped ${unanswered} ms after the ping it ignored`)
	assert.ok(unanswered >= 20_000 && unanswered <= 30_000, `reaped at the next tick, got ${unanswered} ms`)
	return created.data.ownerToken
}

const restart = async (ownerToken) => {
	const open = await (await fetch(`${address}/socket.io/?EIO=4&transport=polling`)).text()
	const { sid: stalePollingSid } = JSON.parse(open.slice(1))
	const startsBefore = starts

	await stopServer()
	log('wrangler dev stopped')
	await startServer()
	log('wrangler dev restarted')

	const stalePoll = await fetch(`${address}/socket.io/?EIO=4&transport=polling&sid=${stalePollingSid}`)
	assert.equal(stalePoll.status, 400)
	assert.deepEqual(await stalePoll.json(), { code: 1, message: 'Session ID unknown' })

	const owner = await openClient({})
	const pollingWatcher = await openClient({ transports: ['polling'], upgrade: false })
	const watcherPings = []
	pollingWatcher.io.engine.on('ping', () => watcherPings.push(Date.now()))
	const watcherSince = Date.now()
	assert.ok(starts > startsBefore, 'a fresh object started')
	assert.equal((await roomEntry(owner)).isOwner, false, 'the room survived the restart without its owner')

	const reclaimed = await emitAck(owner, 'join_room', { roomName, data: { ownerToken } })
	assert.equal(reclaimed.data.isOwner, true)
	assert.equal(reclaimed.data.message, 'Room reclaimed.')

	const guest = await openClient()
	const replayed = once(guest, 'media_event')
	await emitAck(guest, 'join_room', { roomName, data: {} })
	assert.equal((await replayed).data.sequence, 2, 'the snapshot from before the restart replays')
	assert.equal(await publish(owner, guest, 3000), 3, 'sequence numbering continues')
	log('room, owner reclaim, replay and sequence continuity survived the restart')

	await until(() => Date.now() - watcherSince > 55_000, 60_000, 'the polling watcher to outlive a ping cycle')
	assert.equal(pollingWatcher.connected, true, 'a polling-only client survives past pingInterval + pingTimeout')
	assert.ok(watcherPings.length >= 2, `polling client got ${watcherPings.length} pings`)
	log(`polling-only client still connected after 55 s with ${watcherPings.length} pings`)
}

const main = async () => {
	await startServer()
	log(`wrangler dev on ${address}, state in ${persistDir}`)
	const ownerToken = await hibernation()
	await restart(ownerToken)
	log('all lifecycle checks passed')
}

main().then(() => 0, (err) => {
	console.error(err)
	return 1
}).then(async (code) => {
	clients.forEach((socket) => socket.disconnect())
	if (server) await stopServer().catch(() => {})
	fs.rmSync(persistDir, { recursive: true, force: true })
	process.exit(code)
})
