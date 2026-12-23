/** Test support: an in-process herdr-core speaking JSON-RPC 2.0 NDJSON on a real Unix socket. */
import net from "node:net";

export type MockTerminal = {
  address: string;
  name?: string | null;
  argv?: string[];
  cwd?: string;
  turn?: number;
  reported?: boolean;
  status?: { state: string; app?: string; kind?: string } | null;
  status_ms?: number | null;
  labels?: Record<string, string>;
  parent?: string | null;
  foreground?: { cwd: string } | null;
  text?: string;
};

export type MockRequest = { method: string; params: Record<string, unknown> };

export async function mockHerdrCore(socketPath: string, terminals: MockTerminal[] = []) {
  const state = { terminals };
  const requests: MockRequest[] = [];
  const subscribers = new Set<net.Socket>();
  const clients = new Set<net.Socket>();
  let seq = 0;

  const reply = (method: string, params: Record<string, unknown>): unknown => {
    switch (method) {
      case "server.status":
        return { version: "0.0.0", live: state.terminals.length };
      case "terminal.list":
        return { terminals: state.terminals, hidden_finished: 0, machines: [] };
      case "terminal.get":
        return state.terminals.find((t) => t.address === params.terminal);
      case "terminal.read":
        return {
          text:
            state.terminals.find((t) => t.address === params.terminal)?.text ??
            `output of ${String(params.terminal)}\n`,
          complete: true,
          how: "history",
        };
      case "terminal.run": {
        const address = `t${state.terminals.length + 10}`;
        const terminal = {
          address,
          name: (params.name as string | undefined) ?? null,
          argv: params.argv as string[],
          cwd: params.cwd as string,
        };
        state.terminals.push(terminal);
        return terminal;
      }
      case "terminal.send":
        return { turn: 1 };
      case "terminal.keys":
        return { ok: true };
      case "terminal.wait":
        return { terminal: params.terminal, ended: true, reason: "status", turn: 0 };
      case "terminal.kill":
        return state.terminals.find((t) => t.address === params.terminal);
      case "terminal.rm":
        return { removed: params.terminal };
      case "events.subscribe":
        return { seq, terminals: state.terminals };
      default:
        return undefined;
    }
  };

  const server = net.createServer((sock) => {
    clients.add(sock);
    sock.on("error", () => {});
    sock.on("close", () => {
      clients.delete(sock);
      subscribers.delete(sock);
    });
    let buffer = "";
    sock.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      for (;;) {
        const nl = buffer.indexOf("\n");
        if (nl === -1) break;
        const req = JSON.parse(buffer.slice(0, nl)) as MockRequest & { id: number };
        buffer = buffer.slice(nl + 1);
        requests.push({ method: req.method, params: req.params });
        if (req.method === "events.subscribe") subscribers.add(sock);
        sock.write(
          `${JSON.stringify({ jsonrpc: "2.0", id: req.id, result: reply(req.method, req.params) })}\n`,
        );
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));

  return {
    state,
    requests,
    subscribers,
    /** Parameters of every request for `method`, in order. */
    calls: (method: string) => requests.filter((r) => r.method === method).map((r) => r.params),
    emit(type: string, terminal?: string) {
      seq += 1;
      for (const sock of subscribers) {
        sock.write(
          `${JSON.stringify({ jsonrpc: "2.0", method: "event", params: { seq, type, terminal, data: {} } })}\n`,
        );
      }
    },
    close() {
      for (const sock of clients) sock.destroy();
      server.close();
    },
  };
}
