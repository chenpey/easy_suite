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
    const state = { id: `peer-${seq}`, disposed: 0, aborted: false }
    const peer = {
      id: state.id,
      signal: controller.signal,
      dispose() {
        state.disposed += 1
        controller.abort()
        return Promise.resolve()
      },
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
  socket.destroy = () => {
    socket.destroyed = true
    socket.emit('close')
  }
  return socket
}

function nowSeconds() {
  return Date.now() / 1000
}

test('one Access login reuses its Peer until released', () => {
  const { createPeer, states } = makeFactory()
  const store = new PeerStore({ createPeer })
  const claims = { exp: nowSeconds() + 3600 }
  const first = store.acquire(claims, 'login-1')
  const second = store.acquire(claims, 'login-1')
  assert.equal(first, second)
  assert.equal(states.length, 1)
  assert.equal(store.size, 1)
  assert.equal(store.isOwned(first.id), true)
  store.dispose()
  assert.equal(states[0].disposed, 1)
  assert.equal(store.size, 0)
})

test('a Peer expires at exp + clock skew and loses its socket', async () => {
  const { createPeer, states } = makeFactory()
  const store = new PeerStore({ createPeer })
  const exp = nowSeconds() + 0.05
  const peer = store.acquire({ exp }, 'short-lived')
  const socket = makeSocket()
  assert.equal(store.attachSocket(peer.id, socket), true)
  await new Promise((resolve) => setTimeout(resolve, 180))
  assert.equal(peer.signal.aborted, true)
  assert.equal(states[0].disposed, 1)
  assert.equal(socket.destroyed, true)
  assert.equal(store.size, 0)
  store.dispose()
})

test('the 33rd login evicts the earliest-expiring idle Peer and keeps busy sessions', () => {
  const { createPeer, states } = makeFactory()
  const store = new PeerStore({ createPeer, maxPeers: 32 })
  const base = nowSeconds() + 3600
  const first = store.acquire({ exp: base + 1 }, 'login-0')
  const firstSocket = makeSocket()
  store.attachSocket(first.id, firstSocket)
  let idle
  for (let i = 1; i < 32; i += 1) {
    const peer = store.acquire({ exp: base + 1 + i / 100 }, `login-${i}`)
    if (i === 1) idle = peer
  }
  assert.equal(store.size, 32)
  const last = store.acquire({ exp: base + 100 }, 'login-32')
  assert.equal(store.size, 32)
  assert.equal(store.isOwned(first.id), true)
  assert.equal(store.isOwned(idle.id), false)
  assert.equal(store.isOwned(last.id), true)
  assert.equal(first.signal.aborted, false)
  assert.equal(states[0].disposed, 0)
  assert.equal(firstSocket.destroyed, false)
  assert.equal(idle.signal.aborted, true)
  assert.equal(states[1].disposed, 1)
  store.dispose()
  assert.equal(store.size, 0)
})

test('eviction falls back to the earliest-expiring Peer when every session is busy', () => {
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
  assert.equal(store.size, 2)
  assert.equal(store.isOwned(first.id), false)
  assert.equal(store.isOwned(second.id), true)
  assert.equal(store.isOwned(third.id), true)
  assert.equal(states[0].disposed, 1)
  assert.equal(states[1].disposed, 0)
  assert.equal(firstSocket.destroyed, true)
  assert.equal(secondSocket.destroyed, false)
  store.dispose()
})

test('the default peer cap is 64 and evicts the earliest-expiring idle session at 65', () => {
  const { createPeer, states } = makeFactory()
  const store = new PeerStore({ createPeer })
  const base = nowSeconds() + 3600
  const peers = []
  for (let i = 0; i < 64; i += 1) peers.push(store.acquire({ exp: base + 1 + i / 100 }, `login-${i}`))
  assert.equal(store.size, 64)
  assert.equal(peers.every((peer) => store.isOwned(peer.id)), true)
  const last = store.acquire({ exp: base + 100 }, 'login-64')
  assert.equal(store.size, 64)
  assert.equal(store.isOwned(peers[0].id), false)
  assert.equal(store.isOwned(last.id), true)
  assert.equal(states[0].disposed, 1)
  store.dispose()
})

test('external Peer abort removes it without disposing it again', () => {
  const { createPeer, states } = makeFactory()
  const store = new PeerStore({ createPeer })
  const peer = store.acquire({ exp: nowSeconds() + 3600 }, 'login-1')
  states[0].controller.abort()
  assert.equal(store.size, 0)
  assert.equal(store.isOwned(peer.id), false)
  assert.equal(states[0].disposed, 0)
  store.dispose()
})

test('dispose releases every Peer and destroys tracked sockets', () => {
  const { createPeer, states } = makeFactory()
  const store = new PeerStore({ createPeer })
  const a = store.acquire({ exp: nowSeconds() + 3600 }, 'a')
  const b = store.acquire({ exp: nowSeconds() + 3600 }, 'b')
  const socketA = makeSocket()
  const socketB = makeSocket()
  store.attachSocket(a.id, socketA)
  store.attachSocket(b.id, socketB)
  store.attachSocket('unknown-peer', makeSocket())
  store.dispose()
  assert.equal(store.size, 0)
  assert.equal(states.every((state) => state.disposed === 1), true)
  assert.equal(socketA.destroyed, true)
  assert.equal(socketB.destroyed, true)
})

test('an already destroyed socket is not retained for a later release', () => {
  const { createPeer } = makeFactory()
  const store = new PeerStore({ createPeer })
  const peer = store.acquire({ exp: nowSeconds() + 3600 }, 'login-1')
  const socket = makeSocket()
  socket.destroyed = true
  let destroys = 0
  socket.destroy = () => { destroys += 1 }
  const attached = store.attachSocket(peer.id, socket)
  store.dispose()
  assert.equal(attached, false)
  assert.equal(destroys, 0)
})

test('a disposed store refuses new peers and socket attachment', () => {
  const { createPeer, states } = makeFactory()
  const store = new PeerStore({ createPeer })
  const peer = store.acquire({ exp: nowSeconds() + 3600 }, 'before-dispose')
  store.dispose()
  assert.equal(store.acquire({ exp: nowSeconds() + 3600 }, 'after-dispose'), undefined)
  assert.equal(store.attachSocket(peer.id, makeSocket()), false)
  assert.equal(states.length, 1)
})

test('a Peer that is already aborted after creation is disposed and refused', () => {
  let created = 0
  const store = new PeerStore({
    createPeer: () => {
      created += 1
      const controller = new AbortController()
      controller.abort()
      return {
        id: 'aborted-peer',
        signal: controller.signal,
        dispose() {
          this.disposed = (this.disposed ?? 0) + 1
          return Promise.resolve()
        },
      }
    },
  })
  assert.equal(store.acquire({ exp: nowSeconds() + 3600 }, 'aborted'), undefined)
  assert.equal(created, 1)
  assert.equal(store.size, 0)
})

test('missing or invalid exp is never admitted', () => {
  const { createPeer, states } = makeFactory()
  const store = new PeerStore({ createPeer })
  assert.equal(store.acquire({}, 'no-exp'), undefined)
  assert.equal(store.acquire({ exp: 'soon' }, 'bad-exp'), undefined)
  assert.equal(store.acquire({ exp: nowSeconds() - 1 }, 'old'), undefined)
  assert.equal(states.length, 0)
})
