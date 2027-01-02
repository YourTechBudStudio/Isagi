import fastifyCompress from '@fastify/compress';
import type { FastifyInstance } from 'fastify';

/**
 * Compresses what the runtime answers, for clients that reach it over the internet: JSON from the API and the web UI's
 * files. Event streams are left alone by the plugin, so events are never held back, and content routes opt out with
 * `compress: false`. The editor and DevTools proxies hijack their replies and pass their backend's bytes through.
 */
export async function installCompression(fastify: FastifyInstance): Promise<void> {
  await fastify.register(fastifyCompress, {
    // Brotli where the browser offers it, which is only over HTTPS.
    encodings: ['br', 'gzip'],
    globalDecompression: false,
  });
}

/**
 * Options for the runtime's WebSocket server. They cover every socket, for clients that reach the runtime over the
 * internet: terminal output, runtime events and CDP replies are compressed whenever they are longer than the threshold,
 * and only the browser stream decides frame by frame. Shorter messages, such as a keystroke's echo, are sent as they
 * are. The level is zlib's fastest, which costs local clients least; a higher one makes JPEG frames no smaller.
 */
export const webSocketServerOptions = {
  perMessageDeflate: { threshold: 1024, zlibDeflateOptions: { level: 1 } },
};
