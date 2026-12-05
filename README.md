# Syncer server

Socket.IO room coordinator for the Syncer desktop extension and mobile prototype.

## Protocol v2

The server preserves the original Socket.IO event names but accepts only complete protocol-v2 playback envelopes. It rejects legacy flat payloads, assigns room-scoped sequence numbers, caches the latest stream and playback state, and replays that state to joining or reconnecting guests. Only the room owner socket may publish playback events.

Rooms remain public and account-free. Owner tokens allow host reclaim; orphaned and empty rooms are removed by the stale-room cleanup loop.

## Commands

```sh
npm install
npm run build
npm test
npm start
```

`npm test` covers ownership, strict v2 validation, sequence assignment and replay, owner reclaim, and public room listing.

## Cloudflare Workers

`worker/` serves the same room handlers (`sync.ts`) from one Durable Object, `SyncerHub`, which implements the Engine.IO v4 and Socket.IO v5 protocols itself. Unmodified `socket.io-client` v4 clients connect over polling, websocket, or polling upgraded to websocket. Rooms live in the object's memory, so a deploy or an eviction clears them, as a Node restart does.

```sh
npm run cf:dev                                   # wrangler dev on http://127.0.0.1:8787
SYNCER_URL=http://127.0.0.1:8787 npm run cf:test # the server test suite against that URL
npm run cf:deploy                                # type-check worker/, then wrangler deploy
```
