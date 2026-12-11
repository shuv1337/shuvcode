const version = process.argv[2]
const directory = process.cwd()
const location = { directory, project: { id: "project", directory, canonical: directory } }
let probes = 0

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(request) {
    const pathname = new URL(request.url).pathname
    if (pathname === "/api/info") {
      // The old client considered three unanswered probes enough to replace this process.
      if (++probes <= 3) return new Promise<Response>(() => {})
      return Response.json({ version, pid: process.pid, urls: [], paths: { tmp: directory } })
    }
    if (pathname === "/api/config") return Response.json([])
    if (pathname === "/api/model/default") return Response.json({ location, data: null })
    if (pathname === "/api/integration") return Response.json({ location, data: [] })
    return new Response(null, { status: 404 })
  },
})
process.send?.({ url: server.url.toString(), port: server.port })
