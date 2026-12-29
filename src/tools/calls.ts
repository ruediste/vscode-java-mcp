/** Running calls by JSON-RPC request id. Ids are only unique per client, so there can be several for one id. */
const activeCalls = new Map<string | number, Set<AbortController>>();

/**
 * Handles a client's `notifications/cancelled`. It arrives in an HTTP request of its own, and every
 * request gets a new McpServer, so the SDK cannot relate it to the running call.
 */
export function cancelCall(requestId: string | number): void {
    activeCalls.get(requestId)?.forEach(c => c.abort());
}

/** Runs a tool call that the client can cancel. */
export async function trackCall<T>(requestId: string | number, fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const controller = new AbortController();
    const calls = activeCalls.get(requestId) ?? new Set();
    activeCalls.set(requestId, calls.add(controller));
    try {
        return await fn(controller.signal);
    } finally {
        calls.delete(controller);
        if (!calls.size) {
            activeCalls.delete(requestId);
        }
    }
}
