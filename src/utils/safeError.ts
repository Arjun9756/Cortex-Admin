import crypto from 'crypto';
import { Response } from 'express';

export function createErrorId(): string {
    return `ERR-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
}

/**
 * Logs full internal error details (including stack/DB info) with a unique
 * traceable errorId on the server, while returning a sanitized, non-leaking
 * response to the client.
 */
export function handleServerError(
    res: Response,
    context: string,
    err: unknown,
    publicMessage = 'An unexpected server error occurred. Please try again or share the reference ID with support.',
    statusCode = 500
) {
    const errorId = createErrorId();
    console.error(`[${errorId}] [${context}]`, err);
    return res.status(statusCode).json({
        success: false,
        message: publicMessage,
        error: publicMessage,
        errorId
    });
}
