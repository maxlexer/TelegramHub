export default {
  async fetch(request: Request): Promise<Response> {
    if (request.method === "GET" && new URL(request.url).pathname === "/health") return new Response("ok");
    return new Response(null, { status: 404 });
  },
};
