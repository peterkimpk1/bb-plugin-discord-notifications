---
title: Add a low-stock filter to the dashboard
task: DEMO-57
seat: Opus 5.5 · xhigh
status: pr_ready | Pull request open; all checks pass. Ready for review.
pr: https://github.com/example-org/inventory-app/pull/131
pr_title: Add a low-stock filter to the dashboard
checks: 12 passed, 0 failed, 0 pending
---
### UI change: low-stock filter

The dashboard now has a **filter bar** above the cards. *Low stock* is selected by default for warehouse managers, and the matching row is highlighted in the table.

- Filters: All, Low stock, Out of stock, Recently changed
- The third card turns green when no item is below its reorder point
- Keyboard: <kbd>F</kbd> focuses the filter bar

Screenshots are from the synthetic fixture `stock-demo` at 960 × 600.
