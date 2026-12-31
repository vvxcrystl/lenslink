import { DEFAULT_CAMERA_CONTROLS } from "@lenslink/shared";

const PORT = Number(process.env.LENSLINK_PORT ?? 4748);

const server = Bun.serve({
  port: PORT,
  fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/api/health") {
      return Response.json({
        ok: true,
        service: "lenslink",
        defaultResolution: DEFAULT_CAMERA_CONTROLS.resolution,
      });
    }
    return new Response("LensLink Server Skeleton", { status: 200 });
  },
});

console.log(`LensLink skeleton listening on http://127.0.0.1:${server.port}`);
