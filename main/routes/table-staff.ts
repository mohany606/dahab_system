/** Table staff directory API (/api/table-staff) for employees delivering table orders from the cashier. */
import { Router, Request, Response } from 'express';
import { randomUUID } from 'node:crypto';
import { getDatabase, now, withTxn } from '../db';
import { authRateLimit } from '../middleware/security';
import { requireAnyPermission } from '../services/authorization';
import { recordAudit } from '../services/audit-log';

const router = Router();

const MAX_TABLE_STAFF_NAME_LENGTH = 100;
const MAX_TABLE_STAFF_PHONE_LENGTH = 40;

const requireTableStaffRead = requireAnyPermission(
  'pos.use',
  'orders.create',
  'orders.read',
  'staff.view',
  'reports.view',
);

const requireTableStaffWrite = requireAnyPermission(
  'staff.operational.manage',
  'staff.privileged.manage',
);

export interface TableStaffRow {
  id: string;
  name: string;
  phone: string | null;
  is_active: number;
  created_at: string;
  updated_at: string;
}

const SELECT_FIELDS = 'id, name, phone, is_active, created_at, updated_at';

function normalizeName(raw: unknown): { ok: true; value: string } | { ok: false; error: string } {
  if (typeof raw !== 'string') {
    return { ok: false, error: 'Name is required' };
  }
  const trimmed = raw.trim().replace(/\s+/g, ' ');
  if (!trimmed) {
    return { ok: false, error: 'Name is required' };
  }
  if (trimmed.length > MAX_TABLE_STAFF_NAME_LENGTH) {
    return {
      ok: false,
      error: `Name must be at most ${MAX_TABLE_STAFF_NAME_LENGTH} characters`,
    };
  }
  return { ok: true, value: trimmed };
}

function normalizePhone(
  raw: unknown,
): { ok: true; value: string | null } | { ok: false; error: string } {
  if (raw === undefined || raw === null || raw === '') {
    return { ok: true, value: null };
  }
  if (typeof raw !== 'string') {
    return { ok: false, error: 'Phone must be a string' };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: true, value: null };
  }
  if (trimmed.length > MAX_TABLE_STAFF_PHONE_LENGTH) {
    return {
      ok: false,
      error: `Phone must be at most ${MAX_TABLE_STAFF_PHONE_LENGTH} characters`,
    };
  }
  return { ok: true, value: trimmed };
}

function findActiveDuplicateByName(
  db: ReturnType<typeof getDatabase>,
  name: string,
  excludeId?: string,
): TableStaffRow | undefined {
  if (excludeId) {
    return db
      .prepare(
        `SELECT ${SELECT_FIELDS} FROM table_staff WHERE is_active = 1 AND lower(trim(name)) = lower(trim(?)) AND id != ? LIMIT 1`,
      )
      .get(name, excludeId) as TableStaffRow | undefined;
  }
  return db
    .prepare(
      `SELECT ${SELECT_FIELDS} FROM table_staff WHERE is_active = 1 AND lower(trim(name)) = lower(trim(?)) LIMIT 1`,
    )
    .get(name) as TableStaffRow | undefined;
}

// ── List ──────────────────────────────────────────────────────────────────────

router.get('/', requireTableStaffRead, (req: Request, res: Response) => {
  try {
    const db = getDatabase();
    let query = `SELECT ${SELECT_FIELDS} FROM table_staff WHERE 1=1`;
    const params: unknown[] = [];

    if (req.query.active === 'true') {
      query += ' AND is_active = 1';
    } else if (req.query.active === 'false') {
      query += ' AND is_active = 0';
    }

    query += ' ORDER BY is_active DESC, name COLLATE NOCASE ASC';
    const tableStaff = db.prepare(query).all(...params) as TableStaffRow[];
    res.json({ tableStaff });
  } catch (error: unknown) {
    res.locals.postHogError = error;
    console.error('[API] Table staff list error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ── Create ────────────────────────────────────────────────────────────────────

router.post('/', requireTableStaffWrite, authRateLimit(), (req: Request, res: Response) => {
  try {
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<
      string,
      unknown
    >;
    const nameResult = normalizeName(body.name);
    if (!nameResult.ok) {
      return res.status(400).json({ error: nameResult.error });
    }
    const phoneResult = normalizePhone(body.phone);
    if (!phoneResult.ok) {
      return res.status(400).json({ error: phoneResult.error });
    }

    const db = getDatabase();
    const result = withTxn(() => {
      const duplicate = findActiveDuplicateByName(db, nameResult.value);
      if (duplicate) {
        return { conflict: true as const };
      }

      const id = randomUUID();
      const ts = now();
      db.prepare(
        `INSERT INTO table_staff (id, name, phone, is_active, created_at, updated_at)
         VALUES (?, ?, ?, 1, ?, ?)`,
      ).run(id, nameResult.value, phoneResult.value, ts, ts);

      const tableStaffMember = db
        .prepare(`SELECT ${SELECT_FIELDS} FROM table_staff WHERE id = ?`)
        .get(id) as TableStaffRow;

      recordAudit({
        action: 'table_staff.created',
        entityId: id,
        entityName: nameResult.value,
        details: { phone: phoneResult.value },
      });

      return { conflict: false as const, tableStaffMember };
    });

    if (result.conflict) {
      return res
        .status(409)
        .json({ error: 'An active table staff member with this name already exists' });
    }

    res.status(201).json({ tableStaffMember: result.tableStaffMember });
  } catch (error: unknown) {
    res.locals.postHogError = error;
    console.error('[API] Table staff create error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ── Update ────────────────────────────────────────────────────────────────────

router.put('/:id', requireTableStaffWrite, authRateLimit(), (req: Request, res: Response) => {
  try {
    const id = String(req.params.id || '').trim();
    if (!id) {
      return res.status(400).json({ error: 'Table staff id is required' });
    }

    const db = getDatabase();
    const existing = db.prepare(`SELECT ${SELECT_FIELDS} FROM table_staff WHERE id = ?`).get(id) as
      | TableStaffRow
      | undefined;
    if (!existing) {
      return res.status(404).json({ error: 'Table staff member not found' });
    }

    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<
      string,
      unknown
    >;
    const nextName =
      body.name !== undefined
        ? normalizeName(body.name)
        : { ok: true as const, value: existing.name };
    if (!nextName.ok) {
      return res.status(400).json({ error: nextName.error });
    }
    const nextPhone =
      body.phone !== undefined
        ? normalizePhone(body.phone)
        : { ok: true as const, value: existing.phone };
    if (!nextPhone.ok) {
      return res.status(400).json({ error: nextPhone.error });
    }

    const result = withTxn(() => {
      const current = db
        .prepare(`SELECT ${SELECT_FIELDS} FROM table_staff WHERE id = ?`)
        .get(id) as TableStaffRow | undefined;
      if (!current) {
        return { notFound: true as const };
      }

      if (current.is_active === 1) {
        const duplicate = findActiveDuplicateByName(db, nextName.value, id);
        if (duplicate) {
          return { conflict: true as const };
        }
      }

      const ts = now();
      db.prepare(`UPDATE table_staff SET name = ?, phone = ?, updated_at = ? WHERE id = ?`).run(
        nextName.value,
        nextPhone.value,
        ts,
        id,
      );

      const tableStaffMember = db
        .prepare(`SELECT ${SELECT_FIELDS} FROM table_staff WHERE id = ?`)
        .get(id) as TableStaffRow;

      recordAudit({
        action: 'table_staff.updated',
        entityId: id,
        entityName: nextName.value,
        details: {
          previous_name: current.name,
          name: nextName.value,
          phone: nextPhone.value,
        },
      });

      return { tableStaffMember };
    });

    if ('notFound' in result && result.notFound) {
      return res.status(404).json({ error: 'Table staff member not found' });
    }
    if ('conflict' in result && result.conflict) {
      return res
        .status(409)
        .json({ error: 'An active table staff member with this name already exists' });
    }

    res.json({ tableStaffMember: result.tableStaffMember });
  } catch (error: unknown) {
    res.locals.postHogError = error;
    console.error('[API] Table staff update error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ── Deactivate ────────────────────────────────────────────────────────────────

router.post('/:id/deactivate', requireTableStaffWrite, (req: Request, res: Response) => {
  try {
    const id = String(req.params.id || '').trim();
    const db = getDatabase();
    const result = withTxn(() => {
      const existing = db
        .prepare(`SELECT ${SELECT_FIELDS} FROM table_staff WHERE id = ?`)
        .get(id) as TableStaffRow | undefined;
      if (!existing) {
        return { notFound: true as const };
      }

      const ts = now();
      if (existing.is_active !== 0) {
        db.prepare(`UPDATE table_staff SET is_active = 0, updated_at = ? WHERE id = ?`).run(ts, id);
        recordAudit({
          action: 'table_staff.archived',
          entityId: id,
          entityName: existing.name,
        });
      }

      const tableStaffMember = db
        .prepare(`SELECT ${SELECT_FIELDS} FROM table_staff WHERE id = ?`)
        .get(id) as TableStaffRow;
      return { tableStaffMember };
    });

    if ('notFound' in result && result.notFound) {
      return res.status(404).json({ error: 'Table staff member not found' });
    }
    res.json({ tableStaffMember: result.tableStaffMember });
  } catch (error: unknown) {
    res.locals.postHogError = error;
    console.error('[API] Table staff deactivate error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ── Reactivate ────────────────────────────────────────────────────────────────

router.post('/:id/reactivate', requireTableStaffWrite, (req: Request, res: Response) => {
  try {
    const id = String(req.params.id || '').trim();
    const db = getDatabase();
    const result = withTxn(() => {
      const existing = db
        .prepare(`SELECT ${SELECT_FIELDS} FROM table_staff WHERE id = ?`)
        .get(id) as TableStaffRow | undefined;
      if (!existing) {
        return { notFound: true as const };
      }

      const duplicate = findActiveDuplicateByName(db, existing.name, id);
      if (duplicate) {
        return { conflict: true as const };
      }

      const ts = now();
      if (existing.is_active !== 1) {
        db.prepare(`UPDATE table_staff SET is_active = 1, updated_at = ? WHERE id = ?`).run(ts, id);
        recordAudit({
          action: 'table_staff.restored',
          entityId: id,
          entityName: existing.name,
        });
      }

      const tableStaffMember = db
        .prepare(`SELECT ${SELECT_FIELDS} FROM table_staff WHERE id = ?`)
        .get(id) as TableStaffRow;
      return { tableStaffMember };
    });

    if ('notFound' in result && result.notFound) {
      return res.status(404).json({ error: 'Table staff member not found' });
    }
    if ('conflict' in result && result.conflict) {
      return res
        .status(409)
        .json({ error: 'An active table staff member with this name already exists' });
    }
    res.json({ tableStaffMember: result.tableStaffMember });
  } catch (error: unknown) {
    res.locals.postHogError = error;
    console.error('[API] Table staff reactivate error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

export const tableStaffRoutes = router;
