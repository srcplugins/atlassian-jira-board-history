# Changelog

User-facing changes in each released version of Board History for Jira.

## 1.0.1 (unreleased)

- Documentation: the README links the Atlassian Marketplace listing and the demo video.
- **Search boards** keeps every letter typed fast on a slow computer. Before, some could go missing.
- Documentation: the README's Data section now names the record of account IDs the app keeps for its weekly privacy report (when each ID was first stored and which boards may hold it), and its lists of which boards use each filter and which are in each space.

## 1.0.0

- First release: a change history of each Jira board's name, columns, status mappings, WIP limits, column constraint, filter and its query, kanban sub-filter, location and estimation, recorded from install, with who changed it when Jira reports it and when.
- At installation, a starting configuration for each board the app can read, shown apart from the recorded changes.
- A **Sprints** tab in each scrum or team-managed board's history: sprints created, started, completed and deleted since installation, and changes to their names, goals and dates, with who made each change when Jira reports it.
- Compare a column change's statuses and WIP limits before and after, side by side.
- Open a board's history from **Board history** in its ••• menu, or find it under **Apps → Board History**.
- Jira administrators can look up a deleted board's history and last recorded configuration for 90 days after the delete, under **Deleted boards**. A board whose space stays in the trash counts as deleted when Jira's 60-day trash period ends.
- Everyone sees only the boards they can open in Jira, checked each time they look.
- A read-only Rovo agent answers what changed on a board.
- Each week the app reports the account IDs it stores to Atlassian, and removes a closed account's ID from its history.
