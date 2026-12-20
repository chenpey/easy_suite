/**
 * Access-token-scoped DSH owner Peers.
 *
 * Each admitted login keeps one Peer until its Access token expires. Expiry,
 * cap eviction and plugin unload all go through `#release`, so an evicted Peer
 * can never keep an already-admitted WebSocket alive.
 *
 * shortcut: 64 concurrent Access sessions, revisit when multi-user or frequent
 * token refresh makes evictions visible.
 */
const MAX_TIMER_MS = 2 ** 31 - 1

export class PeerStore {
  #createPeer
  #maxPeers
  #clockSkewMs
  #logger
  #now
  #byKey = new Map()
  #owned = new Map()
  #disposed = false

  /**
   * @param options - peer factory (typically `ctx.connection.createPeer`), cap and clock.
   */
  constructor({ createPeer, maxPeers = 64, clockSkewMs = 0, logger, now = Date.now }) {
    this.#createPeer = createPeer
    this.#maxPeers = maxPeers
    this.#clockSkewMs = clockSkewMs
    this.#logger = logger
    this.#now = now
  }

  /** Number of cached login sessions. */
  get size() {
    return this.#byKey.size
  }

  /**
   * @param peerId - DSH Peer id.
   * @returns whether this store created and still owns the Peer.
   */
  isOwned(peerId) {
    return this.#owned.has(peerId)
  }

  /**
   * Reuse the Peer for this Access login or create one.
   * @param claims - verified JWT payload (exp in seconds).
   * @param key - stable login key derived from the verified claims.
   */
  acquire(claims, key) {
    if (this.#disposed) return undefined
    if (typeof claims?.exp !== 'number' || !Number.isFinite(claims.exp)) return undefined
    const nowMs = this.#now()
    const expMs = claims.exp * 1000 + this.#clockSkewMs
    if (nowMs >= expMs) return undefined

    const existing = this.#byKey.get(key)
    if (existing !== undefined) {
      if (!existing.peer.signal.aborted && existing.expMs > nowMs) return existing.peer
      this.#release(existing, true)
    }

    if (this.#byKey.size >= this.#maxPeers) {
      let oldest
      let oldestIdle
      for (const entry of this.#byKey.values()) {
        if (oldest === undefined || entry.expMs < oldest.expMs) oldest = entry
        if (entry.sockets.size === 0 && (oldestIdle === undefined || entry.expMs < oldestIdle.expMs)) oldestIdle = entry
      }
      const victim = oldestIdle ?? oldest
      if (victim !== undefined) this.#release(victim, true)
    }

    let peer
    try {
      peer = this.#createPeer()
    } catch (error) {
      this.#logger?.warn?.('easy-remote: 创建 DSH Peer 失败', error)
      return undefined
    }
    if (peer?.signal?.aborted) {
      try {
        const pending = peer.dispose()
        Promise.resolve(pending).catch((error) => {
          this.#logger?.warn?.('easy-remote: 释放 DSH Peer 失败', error)
        })
      } catch (error) {
        this.#logger?.warn?.('easy-remote: 释放 DSH Peer 失败', error)
      }
      return undefined
    }
    const entry = { key, peer, expMs, sockets: new Set(), timer: undefined, removed: false }
    this.#byKey.set(key, entry)
    this.#owned.set(peer.id, entry)
    peer.signal.addEventListener('abort', () => {
      if (!entry.removed) this.#release(entry, false)
    }, { once: true })
    this.#arm(entry)
    if (entry.removed) return undefined
    return peer
  }

  /**
   * Remember an admitted upgrade socket so it can be destroyed with its login.
   * @param peerId - admitted Peer id.
   * @param socket - upgraded transport.
   * @returns whether an owned Peer now tracks the live socket.
   */
  attachSocket(peerId, socket) {
    if (this.#disposed) return false
    const entry = this.#owned.get(peerId)
    if (entry === undefined) return false
    if (socket.destroyed) return false
    entry.sockets.add(socket)
    socket.once('close', () => {
      entry.sockets.delete(socket)
    })
    return true
  }

  /** Release every cached Peer, socket and timer. */
  dispose() {
    this.#disposed = true
    for (const entry of [...this.#owned.values()]) this.#release(entry, true)
    this.#byKey.clear()
    this.#owned.clear()
  }

  #arm(entry) {
    if (entry.removed) return
    const delay = entry.expMs - this.#now()
    if (delay <= 0) {
      this.#release(entry, true)
      return
    }
    entry.timer = setTimeout(() => {
      entry.timer = undefined
      if (entry.removed) return
      if (this.#now() >= entry.expMs) this.#release(entry, true)
      else this.#arm(entry)
    }, Math.min(delay, MAX_TIMER_MS))
    entry.timer.unref?.()
  }

  #release(entry, disposePeer) {
    if (entry.removed) return
    entry.removed = true
    if (entry.timer !== undefined) {
      clearTimeout(entry.timer)
      entry.timer = undefined
    }
    if (this.#byKey.get(entry.key) === entry) this.#byKey.delete(entry.key)
    if (this.#owned.get(entry.peer.id) === entry) this.#owned.delete(entry.peer.id)
    if (disposePeer) {
      try {
        const pending = entry.peer.dispose()
        Promise.resolve(pending).catch((error) => {
          this.#logger?.warn?.('easy-remote: 释放 DSH Peer 失败', error)
        })
      } catch (error) {
        this.#logger?.warn?.('easy-remote: 释放 DSH Peer 失败', error)
      }
    }
    for (const socket of entry.sockets) {
      try {
        socket.destroy()
      } catch (error) {
        this.#logger?.warn?.('easy-remote: 关闭 WebSocket 失败', error)
      }
    }
    entry.sockets.clear()
  }
}
