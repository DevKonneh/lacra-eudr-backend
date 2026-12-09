/**
 * In-memory data-source double for the REGISTRATION wiring tests.
 *
 * WHY THIS EXISTS (and why it is not the queue harness)
 * ----------------------------------------------------
 * `support/inMemoryRepos.ts` models the assessment queue's tables: it exists so
 * the queue's own guarantees can be tested against real rows. This file solves a
 * different problem — the two HTTP handlers that now have to CALL the queue.
 *
 * Those handlers run a real TypeORM transaction (`createQueryRunner()` →
 * `manager.save(...)` → `commitTransaction()`), so a plain `jest.fn()` stub
 * would hide the one thing the change is about: whether the enqueue happens
 * BEFORE or AFTER the commit. Here a transaction is an observable event written
 * into an ordered log, and repositories really do hold rows, so a test can
 * assert both "the farm was persisted first" and "the queue ran after the
 * commit".
 *
 * The registry lives on `global` and is read lazily on every call, because
 * modules are imported (and service constructors grab repositories) before any
 * `beforeEach` has run. Same reasoning as the queue harness, different tables.
 *
 * Deliberately not named `*.test.ts` so Jest's testMatch will not run it.
 */

type Row = Record<string, any>;

export interface Table {
    name: string;
    rows: Row[];
    create: (partial: Row) => Row;
    save: (rowOrRows: any) => Promise<any>;
    findOne: (args?: any) => Promise<Row | null>;
    findOneBy: (where?: any) => Promise<Row | null>;
    find: (args?: any) => Promise<Row[]>;
    count: () => Promise<number>;
    delete: () => Promise<{ affected: number }>;
    update: () => Promise<{ affected: number }>;
    createQueryBuilder: () => never;
}

export interface Registry {
    tables: Record<string, Table>;
    /** Ordered record of commits, rollbacks and enqueue calls. */
    log: string[];
    commitCalls: number;
    rollbackCalls: number;
    idCounter: number;
}

const ID = () => {
    const r: Registry = current();
    r.idCounter += 1;
    return `id-${r.idCounter}`;
};

function current(): Registry {
    const g = global as any;
    if (!g.__regRegistry) g.__regRegistry = createRegistry();
    return g.__regRegistry;
}

/** TypeORM assigns the id on save; the cascade also reaches `farmer.farms`. */
function assignIds(table: Table, row: Row): void {
    if (!row.id) row.id = ID();
    if (Array.isArray(row.farms)) {
        for (const farm of row.farms) {
            if (!farm.id) farm.id = ID();
            farm.farmer = row;
            if (!table.rows.includes(farm)) table.rows.push(farm);
        }
    }
    if (Array.isArray(row.plots)) {
        for (const plot of row.plots) {
            if (!plot.id) plot.id = ID();
            plot.farm = row;
            if (!table.rows.includes(plot)) table.rows.push(plot);
        }
    }
}

function matches(row: Row, where: Row): boolean {
    return Object.entries(where ?? {}).every(([key, want]) => {
        if (want === undefined) return true;
        if (want && typeof want === "object" && "id" in (want as any)) {
            return row[key]?.id === (want as any).id;
        }
        return row[key] === want;
    });
}

export function createTable(name: string): Table {
    const table: Table = {
        name,
        rows: [],
        create: (partial: Row) => ({ ...partial }),
        save: async (rowOrRows: any) => {
            const rows: Row[] = Array.isArray(rowOrRows) ? rowOrRows : [rowOrRows];
            for (const row of rows) {
                assignIds(table, row);
                const existing = table.rows.find((r) => r.id === row.id);
                // Mutate in place so callers holding the reference see updates,
                // exactly like TypeORM's identity-mapped entity.
                if (existing) Object.assign(existing, row);
                else table.rows.push(row);
            }
            return rowOrRows;
        },
        findOne: async (args: any = {}) => {
            const where = args?.where ?? {};
            return table.rows.find((r) => matches(r, where)) ?? null;
        },
        findOneBy: async (where: any = {}) => table.rows.find((r) => matches(r, where)) ?? null,
        find: async (args: any = {}) => {
            const where = args?.where ?? {};
            let out = table.rows.filter((r) => matches(r, where));
            if (typeof args?.take === "number") out = out.slice(0, args.take);
            return out;
        },
        count: async () => table.rows.length,
        delete: async () => ({ affected: 0 }),
        update: async () => ({ affected: 1 }),
        createQueryBuilder: () => {
            throw new Error("registrationRepos: these handlers must not use a query builder");
        },
    };
    return table;
}

export function createRegistry(): Registry {
    return { tables: {}, log: [], commitCalls: 0, rollbackCalls: 0, idCounter: 0 };
}

/** Fresh state for one test. */
export function resetRegistry(): Registry {
    const r = createRegistry();
    (global as any).__regRegistry = r;
    return r;
}

export function getRegistry(): Registry {
    return current();
}

/** Looks a table up by ENTITY CLASS NAME, creating it on first use. */
export function tableFor(entity: any): Table {
    const r = current();
    const name = typeof entity === "string" ? entity : (entity?.name ?? "Other");
    if (!r.tables[name]) r.tables[name] = createTable(name);
    return r.tables[name];
}

function rowEntityName(entityOrRow: any, maybeRow?: any): { entity: any; row: any } {
    if (maybeRow !== undefined) return { entity: entityOrRow, row: maybeRow };
    return { entity: null, row: entityOrRow };
}

function entityNameOf(entity: any, row: any): string {
    const name = typeof entity === "string" ? entity : entity?.name;
    if (name) return name;
    const ctor = row?.constructor?.name;
    return ctor && ctor !== "Object" ? ctor : "Other";
}

/** The `queryRunner.manager` surface the two handlers actually use. */
export function makeManager(): any {
    return {
        save: async (entityOrRow: any, maybeRow?: any) => {
            const { entity, row } = rowEntityName(entityOrRow, maybeRow);
            return tableFor(entityNameOf(entity, row)).save(row);
        },
        create: (entity: any, partial: any) => ({ ...partial }),
        findOne: async (entity: any, args: any = {}) => tableFor(entityNameOf(entity, null)).findOne(args),
        findOneBy: async (entity: any, where: any = {}) => tableFor(entityNameOf(entity, null)).findOneBy(where),
        find: async (entity: any, args: any = {}) => tableFor(entityNameOf(entity, null)).find(args),
        delete: async () => ({ affected: 0 }),
        update: async () => ({ affected: 1 }),
    };
}

/**
 * The `data-source` module mock.
 *
 * `getRepository` resolves the table lazily on every call, so the singletons
 * built during module import bind to the CURRENT registry rather than to the
 * first (empty) one.
 */
export function makeDataSourceMock() {
    return {
        AppDataSource: {
            getRepository: (entity: any) => tableFor(entity),
            createQueryRunner: () => {
                const r = current();
                return {
                    connect: async () => undefined,
                    startTransaction: async () => undefined,
                    commitTransaction: async () => {
                        r.commitCalls += 1;
                        r.log.push(`commit:${r.commitCalls}`);
                    },
                    rollbackTransaction: async () => {
                        r.rollbackCalls += 1;
                        r.log.push("rollback");
                    },
                    release: async () => undefined,
                    manager: makeManager(),
                };
            },
        },
    };
}
