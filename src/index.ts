import { createServer, getServerPort } from '@devvit/web/server';
import { serve } from '@hono/node-server';
import { app } from './routes';

serve({ fetch: app.fetch, createServer, port: getServerPort() });
