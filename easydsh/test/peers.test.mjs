import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PeerStore } from '../src/peers.js'
function makeFactory() {
  let seq = 0
  const states = []
  const createPeer = () => {
    seq += 1
    const controller = new AbortController()
    const state = { disposed: 0 }
    const peer = {
      id: `peer-${seq}`,
      signal: controller.signal,
      dispose() { state.disposed += 1 ; controller.abort() ; return Promise.resolve() },
    }
    state.controller = controller
    states.push(state)
    return peer
  }
  return { createPeer, states }
}
function makeSocket() {
  const socket = new EventEmitter()
  socket.destroyed = false
  socket.destroy = () => { socket.destroyed = true ; socket.emit('close') }
  return socket
}
const nowSeconds = () => Date.now() / 1000

test('one Access login reuses its Peer and dispose releases peers and sockets', () => {
  const { createPeer, states } = makeFactory()
  const store = new PeerStore({ createPeer })
  const claims = { exp: nowSeconds() + 3600 }
  const first = store.acquire(claims, 'login-1')
  assert.equal(store.acquire(claims, 'login-1'), first); assert.equal(states.length, 1); assert.equal(store.size, 1); assert.equal(store.isOwned(first.id), true)
  const socket = makeSocket()
  assert.equal(store.attachSocket(first.id, socket), true)
  store.dispose()
  assert.equal(states[0].disposed, 1); assert.equal(socket.destroyed, true); assert.equal(store.size, 0)
})

test('a Peer expires at exp + clock skew and loses its socket', async () => {
  const { createPeer, states } = makeFactory()
  const store = new PeerStore({ createPeer })
  const peer = store.acquire({ exp: nowSeconds() + 0.05 }, 'short-lived')
  const socket = makeSocket()
  assert.equal(store.attachSocket(peer.id, socket), true)
  await new Promise((resolve) => setTimeout(resolve, 180))
  assert.equal(peer.signal.aborted, true); assert.equal(states[0].disposed, 1); assert.equal(socket.destroyed, true); assert.equal(store.size, 0)
  store.dispose()
})

test('at the cap the earliest-expiring idle Peer is evicted and busy sessions are kept', () => {
  const { createPeer, states } = makeFactory()
  const store = new PeerStore({ createPeer, maxPeers: 2 })
  const base = nowSeconds() + 3600
  const first = store.acquire({ exp: base + 1 }, 'login-1')
  const second = store.acquire({ exp: base + 2 }, 'login-2')
  const firstSocket = makeSocket()
  const secondSocket = makeSocket()
  store.attachSocket(first.id, firstSocket)
  store.attachSocket(second.id, secondSocket)
  const third = store.acquire({ exp: base + 100 }, 'login-3')
  assert.equal(store.size, 2); assert.equal(store.isOwned(first.id), false); assert.equal(store.isOwned(second.id), true); assert.equal(store.isOwned(third.id), true)
  assert.equal(states[0].disposed, 1); assert.equal(states[1].disposed, 0); assert.equal(firstSocket.destroyed, true); assert.equal(secondSocket.destroyed, false)
  store.dispose()
  const idle = new PeerStore({ createPeer, maxPeers: 2 })
  const oldest = idle.acquire({ exp: base + 1 }, 'a')
  idle.acquire({ exp: base + 2 }, 'b')
  idle.acquire({ exp: base + 100 }, 'c')
  assert.equal(idle.isOwned(oldest.id), false)
  idle.dispose()
})

test('the default Peer cap is 64 and the 65th login evicts the earliest-expiring session', () => {
  const { createPeer, states } = makeFactory()
  const store = new PeerStore({ createPeer })
  const base = nowSeconds() + 3600
  const peers = []
  for (let i = 0; i < 64; i += 1) peers.push(store.acquire({ exp: base + 1 + i / 100 }, `login-${i}`))
  assert.equal(store.size, 64); assert.equal(peers.every((peer) => store.isOwned(peer.id)), true)
  const last = store.acquire({ exp: base + 100 }, 'login-64')
  assert.equal(store.size, 64); assert.equal(store.isOwned(peers[0].id), false); assert.equal(store.isOwned(last.id), true); assert.equal(states[0].disposed, 1)
  store.dispose()
})

test('external abort removes a Peer without disposing it again; disposed stores refuse new peers', () => {
  const { createPeer, states } = makeFactory()
  const store = new PeerStore({ createPeer })
  const peer = store.acquire({ exp: nowSeconds() + 3600 }, 'login-1')
  states[0].controller.abort()
  assert.equal(store.size, 0); assert.equal(store.isOwned(peer.id), false); assert.equal(states[0].disposed, 0)
  const socket = makeSocket()
  store.dispose()
  assert.equal(store.acquire({ exp: nowSeconds() + 3600 }, 'after-dispose'), undefined); assert.equal(store.attachSocket(peer.id, socket), false); assert.equal(states.length, 1)
})

test('a Peer that is aborted at creation, or has a missing/invalid exp, is never admitted', () => {
  const { createPeer, states } = makeFactory()
  const store = new PeerStore({ createPeer })
  assert.equal(store.acquire({}, 'no-exp'), undefined); assert.equal(store.acquire({ exp: 'soon' }, 'bad-exp'), undefined); assert.equal(store.acquire({ exp: nowSeconds() - 1 }, 'old'), undefined); assert.equal(states.length, 0)
  assert.equal(store.size, 0)
  let created = 0
  const abortedStore = new PeerStore({
    createPeer: () => {
      created += 1
      const controller = new AbortController()
      controller.abort()
      return { id: 'aborted-peer', signal: controller.signal, dispose() { this.disposed = (this.disposed ?? 0) + 1 ; return Promise.resolve() }, }
    },
  })
  assert.equal(abortedStore.acquire({ exp: nowSeconds() + 3600 }, 'aborted'), undefined); assert.equal(created, 1); assert.equal(abortedStore.size, 0)
})