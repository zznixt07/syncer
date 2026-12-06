// Measures how long the server takes to notice a polling client that vanishes
// while its GET is held: a guest in the same room watches room_user_count.
// Usage: node test/measure-poll-abort.js http://127.0.0.1:8787
const http = require((process.argv[2] || process.env.SYNCER_URL || '').startsWith('https') ? 'node:https' : 'node:http')
const { io: connect } = require('socket.io-client')

const address = process.argv[2] || process.env.SYNCER_URL
if (!address) throw new Error('pass the server URL')
const endpoint = `${address}/socket.io/?EIO=4&transport=polling`

const main = async () => {
	const open = await (await fetch(endpoint)).text()
	const { sid } = JSON.parse(open.slice(1))
	const post = (body) => fetch(`${endpoint}&sid=${sid}`, { method: 'POST', body })
	const get = async () => (await fetch(`${endpoint}&sid=${sid}`)).text()

	await post('40')
	await get()
	const roomName = `vanish-${Date.now().toString(36)}`
	await post(`420["create_room",{"roomName":"${roomName}","data":{}}]`)
	await get()

	const guest = connect(address, { forceNew: true, reconnection: false, transports: ['websocket'] })
	await new Promise((resolve) => guest.once('connect', resolve))
	await new Promise((resolve) => guest.emit('join_room', { roomName, data: {} }, resolve))
	await get()

	const dropped = new Promise((resolve) => guest.on('room_user_count', (event) => {
		if (event.userCount === 1) resolve()
	}))
	const held = http.get(`${endpoint}&sid=${sid}`)
	held.on('error', () => {})
	await new Promise((resolve) => setTimeout(resolve, 500))
	held.destroy()
	const start = Date.now()
	const timeout = new Promise((resolve) => setTimeout(() => resolve('timeout'), 60_000))
	const outcome = await Promise.race([dropped, timeout])
	console.log(outcome === 'timeout'
		? 'not noticed within 60000 ms'
		: `server noticed the vanished poller after ${Date.now() - start} ms`)
	guest.disconnect()
}

main().then(() => process.exit(0), (err) => {
	console.error(err)
	process.exit(1)
})
