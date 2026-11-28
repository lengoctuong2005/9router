# SQLite Parameterization Review

All repository functions under `src/lib/db/repos/` must bind user-supplied values using positional parameters.

## Example
Bad:
```js
db.all(`SELECT * FROM rooms WHERE id = '${roomId}'`);
```

Good:
```js
db.all("SELECT * FROM rooms WHERE id = ?", [roomId]);
```

Dynamic `IN (...)` clauses must generate one `?` placeholder per element and pass the array elements as bound arguments.
