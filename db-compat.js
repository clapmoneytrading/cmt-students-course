const fs = require("fs");

let NativeDatabase = null;
try {
  const candidate = require("better-sqlite3");
  const probe = new candidate(":memory:");
  probe.close();
  NativeDatabase = candidate;
} catch (_) {
  NativeDatabase = null;
}

if (NativeDatabase) {
  module.exports = NativeDatabase;
} else {
  const { DatabaseSync } = require("node:sqlite");

  function normalizeParam(value) {
    if (value === undefined) return null;
    if (typeof value === "boolean") return value ? 1 : 0;
    return value;
  }

  function normalizeParams(args) {
    if (args.length === 1 && Array.isArray(args[0])) {
      return args[0].map(normalizeParam);
    }
    return args.map(normalizeParam);
  }

  function normalizeRunResult(result) {
    if (!result) return { changes: 0, lastInsertRowid: 0 };
    let lastInsertRowid = result.lastInsertRowid;
    if (typeof lastInsertRowid === "bigint") {
      const asNum = Number(lastInsertRowid);
      if (Number.isSafeInteger(asNum)) {
        lastInsertRowid = asNum;
      }
    }
    let changes = result.changes;
    if (typeof changes === "bigint") {
      const asNum = Number(changes);
      if (Number.isSafeInteger(asNum)) {
        changes = asNum;
      }
    }
    return { changes, lastInsertRowid };
  }

  class CompatStatement {
    constructor(stmt) {
      this._stmt = stmt;
    }

    get(...args) {
      const row = this._stmt.get(...normalizeParams(args));
      return row === undefined ? undefined : row;
    }

    all(...args) {
      return this._stmt.all(...normalizeParams(args));
    }

    run(...args) {
      return normalizeRunResult(this._stmt.run(...normalizeParams(args)));
    }
  }

  class CompatDatabase {
    constructor(filePath, options = {}) {
      if (options.fileMustExist && filePath !== ":memory:" && !fs.existsSync(filePath)) {
        throw new Error(`Database file does not exist: ${filePath}`);
      }
      this._db = new DatabaseSync(filePath, {
        readOnly: !!options.readonly
      });
      this._txDepth = 0;
      this._spCounter = 0;
    }

    pragma(str) {
      const sql = `PRAGMA ${str}`;
      try {
        return this._db.prepare(sql).all();
      } catch (_) {
        this._db.exec(sql);
        return [];
      }
    }

    exec(sql) {
      return this._db.exec(sql);
    }

    prepare(sql) {
      return new CompatStatement(this._db.prepare(sql));
    }

    transaction(fn) {
      const self = this;
      return function (...args) {
        const isRoot = self._txDepth === 0;
        const spName = isRoot ? null : `sp_${++self._spCounter}`;
        self._txDepth += 1;
        try {
          if (isRoot) {
            self._db.exec("BEGIN");
          } else {
            self._db.exec(`SAVEPOINT ${spName}`);
          }
          const result = fn(...args);
          if (isRoot) {
            self._db.exec("COMMIT");
          } else {
            self._db.exec(`RELEASE SAVEPOINT ${spName}`);
          }
          return result;
        } catch (err) {
          try {
            if (isRoot) {
              self._db.exec("ROLLBACK");
            } else {
              self._db.exec(`ROLLBACK TO SAVEPOINT ${spName}`);
              self._db.exec(`RELEASE SAVEPOINT ${spName}`);
            }
          } catch (_) {
            // Ignore rollback errors if transaction is already closed.
          }
          throw err;
        } finally {
          self._txDepth -= 1;
        }
      };
    }

    close() {
      return this._db.close();
    }
  }

  module.exports = CompatDatabase;
}
