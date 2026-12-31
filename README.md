# Board History for Jira

[![Check](https://github.com/srcplugins/atlassian-jira-board-history/actions/workflows/check.yml/badge.svg?branch=main)](https://github.com/srcplugins/atlassian-jira-board-history/actions/workflows/check.yml?query=branch%3Amain)

**A change history for your Jira boards.**

Review changes to a board's columns, limits and filter query, and to its sprints. See who made each change when Jira reports it, and compare columns side by side.

[Watch the demo](https://youtu.be/byqn71PzTVI) · [Atlassian Marketplace](https://marketplace.atlassian.com/apps/1664154586/board-history-for-jira) · [Website](https://srcplugins.com/plugins/atlassian/board-history-for-jira/)

## Features

- **Review board changes.** Open **Board history** from the board's ••• menu to see changes to its name, columns, status mappings, work in progress (WIP) limits, column constraint, filter and query, kanban sub-filter, location and estimation.
- **Follow sprint changes.** On a scrum or team-managed board, the history's **Sprints** tab lists sprints created, started, completed and deleted since installation, and changes to their names, goals and start and end dates, with who made each change when Jira reports it. A sprint appears on the board it was created on. A deleted sprint shows its last name, goal and dates.
- **Compare columns.** Select **Compare columns** on a column change to see statuses and WIP limits before and after. Changed columns are marked.
- **Find a board.** Go to **Apps → Board History** and use **Search boards**. The list shows up to 1,000 accessible boards with recorded board changes, most recently changed first. A board with only sprint changes isn't listed: open its history from the board's ••• menu.
- **Look up a deleted board.** Jira administrators can open **Deleted boards** to review a board's history and last recorded configuration for 90 days after a reported deletion.
- **Ask Rovo.** Give the read-only **Board History for Jira** agent the numeric ID of a board you can open. It summarizes up to 20 recent changes to the board's configuration. Sprint changes aren't included.

At installation, the app saves a starting configuration for each board it can read. Each board keeps up to 100 changes and 100 sprint events. Long filter queries and long sprint goals can reduce those numbers. Sprint events are recorded once the board has a history: from its starting configuration, or from its first recorded change. A sprint goal is kept to its first 4,000 characters. A sprint's work items aren't recorded. Swimlanes, quick filters, card layout, board administrators and time tracking are outside the recorded history.

Board History works with scrum and kanban boards in company-managed software spaces, with team-managed software boards and with boards located in service spaces. Boards need Jira Software: sites with only Jira Service Management aren't supported.

For installation, usage and troubleshooting, see the [website documentation](https://srcplugins.com/plugins/atlassian/board-history-for-jira/).

## Changes to Jira

Installation adds **Apps → Board History**, **Board history** in the board menu and, on sites with Rovo, the read-only agent. The app writes only to its own storage. Installing or removing it leaves boards, filters and Jira settings unchanged.

## Permissions

You can view the history of boards you can open in Jira. Earlier filters' queries and earlier spaces' names and keys are visible only when Jira confirms your access to them. Boards reported as deleted or in a trashed space appear only to people with **Administer Jira**, including boards that previously used private filters.

The app records changes in the background. For a newly created board on a private filter, Jira initially supplies only its name and type. Once Jira reports its configuration, the app can also record changes to its columns and filter query.

| Scope | Purpose |
| --- | --- |
| `read:jira-work` | Receive board and sprint events, read board filters' queries as the app, read status names, check whether you can open a board's earlier filters and spaces, and check whether you're a Jira administrator. |
| `read:jira-user` | Receive board events, which Jira sends only to apps with this scope as well. The app reads no user details with it. |
| `read:filter:jira` | Receive filter events, to record a change to a board filter's query. |
| `read:jql:jira` | Receive filter events, which Jira sends only to apps with this scope as well. The app runs no searches with it. |
| `read:board-scope:jira-software` | List the boards the app can read for the starting point. |
| `read:board-scope.admin:jira-software` | Read a board's configuration: as the app when it's created and for the starting point, and as you to check you can open it. |
| `read:project:jira` | List boards and read their configurations, which name each board's space, and receive space events (moved to the trash, restored, deleted), to mark the boards located in that space. |
| `report:personal-data` | Report the stored account IDs to Atlassian each week, as its user privacy rules require, and learn which accounts were closed. |
| `storage:app` | Store board histories and configurations and, for Atlassian's personal data report, the account IDs it stores and which boards hold each. |

## Data

Atlassian Forge stores board configurations, filter queries, sprint names, goals and dates, change times and the account IDs Jira supplies for actors. It also keeps a list of those account IDs, each with when it was first stored and which boards' records may hold it, and lists of which boards use each filter and which are in each space, so the weekly report and Jira's events can find them. A board's sprint events are removed with its history. For boards in a trashed space, the 90-day cleanup period starts when Jira reports the space's permanent deletion, or at the latest when Jira's 60-day trash period ends; until their removal they stay under **Deleted boards** as in the trash, and come back if the space is restored. If Jira never reports a board's deletion, its stored history remains, unlisted. A query change over 90,000 characters isn't recorded. A query that takes more than 92 KB to store, which only one of non-Latin characters can, is kept to its first part and ends in "…".

The app reports stored account IDs to Atlassian weekly and removes closed accounts' IDs from actor fields. Those changes show **Not reported by Jira**. IDs written into board-filter or kanban sub-filter JQL stay in the query. IDs no longer attached to a retained change are forgotten within three weeks.

The app declares no external network access and logs no board content. Forge retains data for 28 days after uninstall. Reinstalling does not automatically restore it. Rovo can receive recent changes, including visible filter queries, under [Atlassian's Rovo data policies](https://support.atlassian.com/rovo/docs/rovo-data-privacy-and-usage-guidelines/).

## Support

For questions, bug reports, or feature requests, email **support@srcplugins.com** or open an issue on [**GitHub**](https://github.com/srcplugins/atlassian-jira-board-history/issues).

## License

[Apache License 2.0](LICENSE.md). Third-party production dependencies are listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
