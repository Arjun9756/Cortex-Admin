import express, { Request, Response, NextFunction } from 'express';
import path from 'path';
import fs from 'fs';
import env from './config/env.config.js';
import { handleServerError } from './utils/safeError.js';
import { initDatabase } from './db/db.init.js';
import { startDatabaseKeepalive, getDatabaseKeepaliveStatus } from './config/db.config.js';

// Import Route Handlers
import clientRoutes from './modules/client/client.route.js';
import licenseRoutes from './modules/license/license.route.js';
import adminRoutes from './modules/admin/admin.route.js';
import analyticsRoutes from './modules/analytics/analytics.route.js';
import { oauthRouter } from './modules/oauth/oauth.route.js';
import emailRoutes from './modules/email/email.route.js';
import complianceRoutes from './modules/compliance/compliance.route.js';

const __filename = import.meta.filename;
const __dirname = path.dirname(__filename);

const app = express();

// Standard Middlewares (25MB limit to comfortably support email attachments and CSV batch imports)
app.use(express.json({ limit: '25mb' }));
app.use(express.urlencoded({ extended: true, limit: '25mb' }));

// CORS Middleware
app.use((req: Request, res: Response, next: NextFunction) => {
    res.header('Access-Control-Allow-Origin', '*');
    res.header('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
    res.header('Access-Control-Allow-Headers', 'Origin, X-Requested-With, Content-Type, Accept, Authorization');
    if (req.method === 'OPTIONS') {
        return res.sendStatus(200);
    }
    next();
});

// Request Logger
app.use((req: Request, res: Response, next: NextFunction) => {
    const start = Date.now();
    res.on('finish', () => {
        const duration = Date.now() - start;
        if (!req.url.startsWith('/css') && !req.url.startsWith('/js') && !req.url.startsWith('/favicon')) {
            console.log(`[${new Date().toISOString()}] ${req.method} ${req.url} - ${res.statusCode} (${duration}ms)`);
        }
    });
    next();
});

// Determine public directory path reliably (works from project root, /src, or Vercel serverless)
function resolvePublicPath(): string {
    const candidates = [
        path.join(process.cwd(), 'public'),
        path.join(__dirname, '..', 'public'),
        path.join(__dirname, 'public')
    ];
    for (const cand of candidates) {
        if (fs.existsSync(path.join(cand, 'index.html'))) {
            return cand;
        }
    }
    return candidates[0] || path.join(process.cwd(), 'public');
}

const publicPath = resolvePublicPath();

// Serve official CortexCo SVG mark for browser tab favicon
app.get(['/favicon.ico', '/favicon.png', '/favicon.svg'], (req: Request, res: Response) => {
    const faviconPath = path.join(publicPath, 'assets', 'cortexco_favicon.svg');
    if (fs.existsSync(faviconPath)) {
        res.setHeader('Content-Type', 'image/svg+xml');
        res.setHeader('Cache-Control', 'public, max-age=86400');
        res.sendFile(faviconPath);
    } else {
        res.status(204).end();
    }
});

// Cache-busting & strict noindex: Admin control plane must never be indexed by search engines
app.use((req: Request, res: Response, next: NextFunction) => {
    res.setHeader('X-Robots-Tag', 'noindex, nofollow, noarchive');
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    next();
});

app.use(express.static(publicPath, { etag: false, maxAge: 0 }));

// Lazy Database Initializer for Serverless / Warm instances
let dbInitPromise: Promise<void> | null = null;
export async function ensureDatabaseReady() {
    if (!dbInitPromise) {
        dbInitPromise = initDatabase().catch(err => {
            console.error('Database connection / initialization error:', err);
            dbInitPromise = null;
            throw err;
        });
    }
    return dbInitPromise;
}

// Pre-flight database readiness check for database-backed API routes (Email and /login are resilient)
app.use(['/api/clients', '/api/license', '/api/admin', '/api/analytics', '/api/oauth', '/api/compliance', '/clients', '/license', '/admin', '/analytics', '/oauth', '/compliance'], async (req: Request, res: Response, next: NextFunction) => {
    if (
        req.path === '/login' || 
        req.path === '/api/admin/login' || 
        req.path === '/me' || 
        req.path === '/api/admin/me' || 
        (req.originalUrl && (req.originalUrl.includes('/admin/login') || req.originalUrl.includes('/admin/me')))
    ) {
        return next();
    }
    try {
        await ensureDatabaseReady();
        next();
    } catch (err: any) {
        return handleServerError(res, 'Database:PreFlight', err, 'Service temporarily unavailable. Please try again later.');
    }
});

// API Routes (Mounted on /api/... and root fallback)
app.use('/api/clients', clientRoutes);
app.use('/api/license', licenseRoutes);
app.use('/api/admin', adminRoutes);
app.use('/api/analytics', analyticsRoutes);
app.use('/api/oauth', oauthRouter);
app.use('/api/email', emailRoutes);
app.use('/api/compliance', complianceRoutes);

app.use('/clients', clientRoutes);
app.use('/license', licenseRoutes);
app.use('/admin', adminRoutes);
app.use('/analytics', analyticsRoutes);
app.use('/oauth', oauthRouter);
app.use('/email', emailRoutes);
app.use('/compliance', complianceRoutes);

// System Health Endpoint
app.get(['/api/health', '/health'], (req: Request, res: Response) => {
    res.json({
        status: 'online',
        service: 'CortexCo License & Admin Control Plane',
        version: '1.0.2-canonical-admin',
        environment: process.env.VERCEL ? 'vercel-serverless' : 'standalone',
        database_keepalive: getDatabaseKeepaliveStatus(),
        timestamp: new Date().toISOString()
    });
});

// SPA Fallback: Serve index.html for any unmatched non-API requests (Express 5 compatible)
app.use((req: Request, res: Response) => {
    if (req.url === '/api' || req.url.startsWith('/api/') || req.url.startsWith('/api?')) {
        return res.status(404).json({ success: false, message: 'API Route Not Found' });
    }
    const indexPath = path.join(publicPath, 'index.html');
    if (fs.existsSync(indexPath)) {
        return res.sendFile(indexPath);
    }
    res.status(404).send('Not Found');
});

// Global Error Handler
app.use((err: any, req: Request, res: Response, next: NextFunction) => {
    console.error('Unhandled Application Error:', err);
    res.status(500).json({ success: false, message: err.message || 'Internal Server Error' });
});

// Start Server & Bootstrap Database
async function startServer() {
    try {
        await ensureDatabaseReady();
        startDatabaseKeepalive();

        app.listen(env.PORT, () => {
            console.log(`\n=================================================`);
            console.log(`🚀 CORTEX ADMIN & LICENSE SERVER IS RUNNING!`);
            console.log(`📡 URL: http://localhost:${env.PORT}`);
            console.log(`⚡ Ping API: http://localhost:${env.PORT}/api/license/ping`);
            console.log(`🔐 Default Admin: ${env.ADMIN_DEFAULT_EMAIL} / ${env.ADMIN_DEFAULT_PASSWORD}`);
            console.log(`=================================================\n`);
        });
    } catch (err: any) {
        console.error('Failed to start server:', err);
        process.exit(1);
    }
}

// Only listen on port if running directly (standalone mode, not on Vercel)
if (!process.env.VERCEL) {
    startServer();
}

export { app };
export default app;
