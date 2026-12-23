// Bunker's own event feed: what the hub publishes and how a browser listens to it.

export type Listener<Event> = (event: Event) => void

export function createEvents<Event extends { readonly type: string }>() {
  const listeners = new Set<Listener<Event>>()
  const encoder = new TextEncoder()

  function emit(event: Event) {
    listeners.forEach((listener) => listener(event))
  }

  function subscribe(listener: Listener<Event>) {
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
    }
  }

  /** A server-sent-events response that stays open until the browser goes away. */
  function stream(first: readonly Event[] = []) {
    const cleanup: (() => void)[] = []
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        const send = (text: string) => {
          // The browser may have gone between the event and this write.
          try {
            controller.enqueue(encoder.encode(text))
          } catch {
            cleanup.forEach((stop) => stop())
          }
        }
        send(`data: ${JSON.stringify({ type: "hub.connected" })}\n\n`)
        first.forEach((event) => send(`data: ${JSON.stringify(event)}\n\n`))
        cleanup.push(subscribe((event) => send(`data: ${JSON.stringify(event)}\n\n`)))
        const heartbeat = setInterval(() => send(": keepalive\n\n"), 15_000)
        cleanup.push(() => clearInterval(heartbeat))
      },
      cancel() {
        cleanup.forEach((stop) => stop())
      },
    })
    return new Response(body, {
      headers: {
        "content-type": "text/event-stream",
        // `no-transform` keeps the server's compression from buffering the stream.
        "cache-control": "no-cache, no-transform",
        "x-accel-buffering": "no",
      },
    })
  }

  return { emit, subscribe, stream, size: () => listeners.size }
}
