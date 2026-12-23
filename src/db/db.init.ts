import pool, { getSslConfig } from '../config/db.config.js';
import env from '../config/env.config.js';
import { hashPassword } from '../utils/auth.util.js';
import { snowflake } from '../utils/SnowFlakeIdGenerator.js';
import mysql, { RowDataPacket } from 'mysql2/promise';

export async function initDatabase() {
    const dbName = env.DATABASE_SQL_DATABASE || 'cortex_admin';

    // Step 0: Auto-create database on TiDB Cloud / MySQL if not exists
    try {
        const bootstrapConn = await mysql.createConnection({
            host: env.DATABASE_SQL_HOST,
            port: parseInt(env.DATABASE_SQL_PORT || '4000', 10),
            user: env.DATABASE_SQL_USER,
            password: env.DATABASE_SQL_PASSWORD,
            ssl: getSslConfig(),
            connectTimeout: 15000
        });
        await bootstrapConn.query(`CREATE DATABASE IF NOT EXISTS \`${dbName}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;`);
        await bootstrapConn.end();
        console.log(`✅ Ensured database '${dbName}' exists on TiDB / MySQL cluster.`);
    } catch (bootErr: any) {
        console.warn(`⚠️ Pre-check database creation note: ${bootErr.message}`);
    }

    let connection: any;
    try {
        connection = await pool.getConnection();
        console.log('🔧 Checking & initializing database schema in:', dbName);

        // 1. Clients Table
        await connection.query(`
            CREATE TABLE IF NOT EXISTS clients (
                id VARCHAR(32) PRIMARY KEY,
                org_name VARCHAR(255) NOT NULL,
                contact_name VARCHAR(255) NOT NULL,
                email VARCHAR(255) NOT NULL UNIQUE,
                phone VARCHAR(20),
                status ENUM('active', 'inactive', 'suspended') DEFAULT 'active',
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
                INDEX idx_email (email),
                INDEX idx_status (status)
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
        `);

        // 2. Licenses Table (max_machines: how many unique HWIDs are allowed)
        await connection.query(`
            CREATE TABLE IF NOT EXISTS licenses (
                id VARCHAR(32) PRIMARY KEY,
                client_id VARCHAR(32) NOT NULL,
                license_key VARCHAR(68) NOT NULL UNIQUE,
                status ENUM('active', 'expired', 'suspended', 'revoked') DEFAULT 'active',
                issued_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                expiry_date DATETIME NOT NULL,
                last_validated_at DATETIME,
                max_pings_per_day INT DEFAULT 4,
                max_machines INT DEFAULT 1,
                FOREIGN KEY (client_id) REFERENCES clients(id) ON DELETE CASCADE,
                INDEX idx_license_key (license_key),
                INDEX idx_status (status),
                INDEX idx_client_id (client_id)
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
        `);

        // Add max_machines column if it doesn't exist (robust migration for MySQL 8.0)
        try {
            const [cols]: any = await connection.query(`
                SELECT COLUMN_NAME 
                FROM INFORMATION_SCHEMA.COLUMNS 
                WHERE TABLE_SCHEMA = DATABASE() 
                  AND TABLE_NAME = 'licenses' 
                  AND COLUMN_NAME = 'max_machines'
            `);
            if (!cols || cols.length === 0) {
                await connection.query(`ALTER TABLE licenses ADD COLUMN max_machines INT DEFAULT 1`);
                console.log('✅ Successfully added max_machines column to licenses table');
            }
        } catch (colErr: any) {
            console.error('⚠️ Could not alter licenses table for max_machines:', colErr.message);
        }

        // 3. License HWIDs Table — stores all registered hardware IDs per license
        await connection.query(`
            CREATE TABLE IF NOT EXISTS license_hwids (
                id VARCHAR(32) PRIMARY KEY,
                license_id VARCHAR(32) NOT NULL,
                hwid VARCHAR(512) NOT NULL,
                label VARCHAR(255),
                first_seen_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                last_seen_at TIMESTAMP NULL DEFAULT NULL,
                is_blocked TINYINT(1) DEFAULT 0,
                FOREIGN KEY (license_id) REFERENCES licenses(id) ON DELETE CASCADE,
                UNIQUE KEY uniq_license_hwid (license_id, hwid),
                INDEX idx_license_id (license_id),
                INDEX idx_hwid (hwid(128))
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
        `);

        // Migration: Ensure last_seen_at is nullable and DOES NOT mutate on admin row updates
        try {
            await connection.query(`
                ALTER TABLE license_hwids 
                MODIFY COLUMN last_seen_at TIMESTAMP NULL DEFAULT NULL
            `);
        } catch (hwidColErr: any) {
            console.error('⚠️ Could not alter license_hwids last_seen_at column:', hwidColErr.message);
        }

        // 4. Usage Logs Table (client_id & license_id nullable so failed pings from unauthorized keys can be recorded safely)
        await connection.query(`
            CREATE TABLE IF NOT EXISTS usage_logs (
                id VARCHAR(32) PRIMARY KEY,
                client_id VARCHAR(32) NULL,
                license_id VARCHAR(32) NULL,
                action_type ENUM('ping', 'query', 'export', 'other') NOT NULL,
                query_count INT DEFAULT 0,
                status ENUM('success', 'failed') DEFAULT 'success',
                ip_address VARCHAR(45),
                metadata JSON,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                FOREIGN KEY (client_id) REFERENCES clients(id) ON DELETE SET NULL,
                FOREIGN KEY (license_id) REFERENCES licenses(id) ON DELETE SET NULL,
                INDEX idx_client_created (client_id, created_at),
                INDEX idx_action_type (action_type),
                INDEX idx_created_at (created_at),
                INDEX idx_status (status)
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
        `);

        // 5. Admin Users Table
        await connection.query(`
            CREATE TABLE IF NOT EXISTS admin_users (
                id VARCHAR(32) PRIMARY KEY,
                name VARCHAR(255) NOT NULL,
                email VARCHAR(255) NOT NULL UNIQUE,
                password_hash VARCHAR(255) NOT NULL,
                role ENUM('super_admin', 'admin', 'viewer') DEFAULT 'admin',
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                INDEX idx_email (email)
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
        `);

        // 6. Client Connectors Table (Tracks OAuth tools connected by self-hosted clients)
        await connection.query(`
            CREATE TABLE IF NOT EXISTS client_connectors (
                id VARCHAR(32) PRIMARY KEY,
                client_id VARCHAR(32) NOT NULL,
                license_key VARCHAR(68) NOT NULL,
                provider ENUM('github', 'slack', 'jira', 'clickup') NOT NULL,
                status ENUM('connected', 'disconnected', 'needs_reauth') DEFAULT 'connected',
                account_name VARCHAR(255),
                account_email VARCHAR(255),
                account_id VARCHAR(255),
                scopes JSON,
                connected_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
                FOREIGN KEY (client_id) REFERENCES clients(id) ON DELETE CASCADE,
                UNIQUE KEY uniq_license_provider (license_key, provider),
                INDEX idx_license (license_key),
                INDEX idx_client_id (client_id)
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
        `);

        // Ensure existing deployments expand provider ENUM to include 'clickup'
        try {
            await connection.query(`ALTER TABLE client_connectors MODIFY COLUMN provider ENUM('github', 'slack', 'jira', 'clickup') NOT NULL`);
        } catch {
            // already up-to-date or unsupported in current engine state
        }

        try {
            await connection.query('ALTER TABLE client_connectors ADD COLUMN webhook_url VARCHAR(500) NULL AFTER scopes');
        } catch {
            // column already exists
        }

        // 6b. Client Compliance & Terms Tracking Table (maps directly to cortexco.in/terms v2027-01-01)
        await connection.query(`
            CREATE TABLE IF NOT EXISTS client_compliance (
                client_id VARCHAR(32) PRIMARY KEY,
                terms_version VARCHAR(32) DEFAULT '2027-01-01',
                terms_accepted_at DATETIME NULL,
                plan_type ENUM('pilot_60d', 'monthly', 'annual', 'enterprise') DEFAULT 'pilot_60d',
                order_form_ref VARCHAR(120) NULL,
                auto_renewal TINYINT(1) DEFAULT 1,
                dpa_signed TINYINT(1) DEFAULT 0,
                payment_status ENUM('current', 'overdue_grace', 'overdue_15d', 'waived') DEFAULT 'current',
                overdue_since DATETIME NULL,
                registry_token_revoked TINYINT(1) DEFAULT 0,
                termination_date DATETIME NULL,
                deletion_due_at DATETIME NULL,
                deletion_confirmed_at DATETIME NULL,
                breach_notice_at DATETIME NULL,
                compliance_notes TEXT NULL,
                updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
                FOREIGN KEY (client_id) REFERENCES clients(id) ON DELETE CASCADE,
                INDEX idx_compliance_payment (payment_status),
                INDEX idx_compliance_deletion_due (deletion_due_at)
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
        `);

        // 7. High-Performance Indexing Suite & Self-Healing Optimization
        const ensureIndex = async (tableName: string, indexName: string, columnsSql: string) => {
            try {
                const [rows]: any = await connection.query(`
                    SELECT INDEX_NAME 
                    FROM INFORMATION_SCHEMA.STATISTICS 
                    WHERE TABLE_SCHEMA = DATABASE() 
                      AND TABLE_NAME = ? 
                      AND INDEX_NAME = ?
                    LIMIT 1
                `, [tableName, indexName]);
                if (!rows || rows.length === 0) {
                    await connection.query(`ALTER TABLE ${tableName} ADD INDEX ${indexName} (${columnsSql})`);
                    console.log(`✅ Applied index optimization: ${tableName}.${indexName} (${columnsSql})`);
                }
            } catch (idxErr: any) {
                console.error(`⚠️ Could not ensure index ${indexName} on ${tableName}:`, idxErr.message);
            }
        };

        // usage_logs high-throughput telemetry indexes
        await ensureIndex('usage_logs', 'idx_usage_action_created', 'action_type, created_at');
        await ensureIndex('usage_logs', 'idx_usage_action_status_created', 'action_type, status, created_at');
        await ensureIndex('usage_logs', 'idx_usage_license_created', 'license_id, created_at');
        await ensureIndex('usage_logs', 'idx_usage_ip_created', 'ip_address, created_at');

        // licenses index optimizations (removes filesort on expiration & timeline)
        await ensureIndex('licenses', 'idx_licenses_status_expiry', 'status, expiry_date');
        await ensureIndex('licenses', 'idx_licenses_expiry', 'expiry_date');
        await ensureIndex('licenses', 'idx_licenses_issued', 'issued_at');
        await ensureIndex('licenses', 'idx_licenses_client_status', 'client_id, status');

        // clients indexes
        await ensureIndex('clients', 'idx_clients_created', 'created_at');
        await ensureIndex('clients', 'idx_clients_status_created', 'status, created_at');

        // license_hwids indexes
        await ensureIndex('license_hwids', 'idx_hwids_license_blocked', 'license_id, is_blocked');
        await ensureIndex('license_hwids', 'idx_hwids_last_seen', 'last_seen_at');
        await ensureIndex('license_hwids', 'idx_hwids_first_seen', 'first_seen_at');
        await ensureIndex('license_hwids', 'idx_hwids_blocked', 'is_blocked');

        // client_connectors
        await ensureIndex('client_connectors', 'idx_connectors_client_status', 'client_id, status');

        // Sync/Seed default super admin from env
        const adminEmail = (env.ADMIN_DEFAULT_EMAIL || 'admin@cortex.com').toLowerCase().trim();
        const passwordHash = hashPassword(env.ADMIN_DEFAULT_PASSWORD || 'Admin@Cortex2026');
        const [existing]: any = await connection.query(
            'SELECT id FROM admin_users WHERE email = ?',
            [adminEmail]
        );

        if (existing && existing.length > 0) {
            await connection.query(
                'UPDATE admin_users SET password_hash = ?, role = ? WHERE email = ?',
                [passwordHash, 'super_admin', adminEmail]
            );
            console.log(`✅ Default Super Admin synchronized with .env: ${adminEmail}`);
        } else {
            const adminId = snowflake.nextID().toString();
            await connection.query(
                'INSERT INTO admin_users (id, name, email, password_hash, role) VALUES (?, ?, ?, ?, ?)',
                [adminId, 'Super Admin', adminEmail, passwordHash, 'super_admin']
            );
            console.log(`✅ Default Super Admin created from .env: ${adminEmail}`);
        }

        console.log('✅ Database schema initialized successfully.');
    } catch (err: any) {
        console.error('❌ Database initialization error:', err.message);
        throw err;
    } finally {
        if (connection) {
            connection.release();
        }
    }
}
