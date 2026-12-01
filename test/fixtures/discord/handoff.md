---
title: Speed up the stock report export
task: DEMO-41
seat: Opus 5.5 · xhigh
status: working | Profiling the export and replacing the per-row queries.
---
## Handoff: stock report export

The export now builds the whole report from **one query** instead of one query per row. On the synthetic fixture with 20,000 rows it drops from 41 s to 2.6 s. The pull request is [#128](https://github.com/example-org/inventory-app/pull/128); the profiling notes are in the [build thread](https://demo.getbb.app/projects/proj_demo/threads/thr_demo123), and the review is in @thread:thr_demo456.

### What changed

| Step | Before | After | Change |
|---|---:|---:|---:|
| Load rows | 38.2 s | 1.9 s | −95% |
| Format cells | 2.1 s | 0.5 s | −76% |
| Write file | 0.7 s | 0.2 s | −71% |
| **Total** | **41.0 s** | **2.6 s** | **−94%** |

```ts
export async function loadRows(db: Db, warehouseId: string): Promise<StockRow[]> {
  // One round trip: the join replaces 20,000 lookups.
  return db.query<StockRow>(`
    select i.sku, i.name, s.quantity, s.updated_at
    from items i
    join stock s on s.item_id = i.id
    where s.warehouse_id = $1
    order by i.sku`, [warehouseId]);
}
```

### Files changed

- `src/reports/stock/load.ts`: one joined query replaces the per-row lookups
- `src/reports/stock/format.ts`: cells are formatted in one pass, with the number formatter created once
- `src/reports/stock/stream.ts`: new; streams rows to the file above 500,000 rows
- `src/reports/stock/load.test.ts`: covers empty, single-row and 20,000-row warehouses
- `docs/reports.md`: notes the streaming threshold and the legacy flag

```ts
test('the joined query returns rows in SKU order', async () => {
  const rows = await loadRows(db, 'wh_fixture');
  expect(rows).toHaveLength(20_000);
  expect(rows.map(r => r.sku)).toEqual([...rows.map(r => r.sku)].sort());
});
```

#### Checks

- [x] `npm run typecheck`
- [x] Unit tests: 214 passed
- [x] Export of the 20,000-row fixture matches the old output byte for byte
- [ ] Load test on the staging copy
  - waits for the nightly snapshot
  - then run `npm run load:export -- --rows 200000`

### Risks

1. Very large warehouses hold the result in memory. Above 500,000 rows the export streams instead; that path has its own test.
2. The old per-row path is still reachable behind `EXPORT_LEGACY=1` for one release.

<details><summary>Raw timings</summary>
Run 1: 2.61 s<br>Run 2: 2.58 s<br>Run 3: 2.64 s
</details>

```inline-vis
<div><h3>Export time</h3><p>41.0 s before, 2.6 s after</p><script>draw()</script></div>
```

Local preview was at http://localhost:5173/reports/stock and the notes are in /Users/agent/work/inventory-app/notes/export.md. The staging key is `sk-ant-api03-SYNTHETICabcdefghijklmnopqrstuvwxyz` and must be rotated. @everyone please review <@123456789012345678>.

### Decisions

- Kept the CSV column order exactly as before, so the finance import keeps working without a change on their side.
- Chose a joined query over a cache: the cache would have needed invalidation on every stock movement, and the join is fast enough on its own.
- Left the legacy path behind a flag for one release instead of deleting it, so a rollback is a setting rather than a deploy.

### Next

Review and merge #128 after the load test. The follow-up task:

::task{key="DEMO-42"}
