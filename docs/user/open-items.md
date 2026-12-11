# Open items

Open items is a personal list of follow-ups across your T3 Code threads and connected work sources. It helps you see what needs your attention, what is waiting on someone else, and what you have already closed. It does not send push notifications.

## Turn it on

Open **Settings → Open items** and enable **Show Open items**. The list appears in the sidebar on web and desktop, and in its own tab on mobile.

T3 threads with agents waiting for an answer or approval appear automatically. You can also add your own item with **Add item**.

## Connect work sources

Create or edit a scheduled task in **Settings → Scheduled tasks**, enable **Send to Open items**, and choose the sources to check (**Slack**, **Jira**, and **Outlook** are selected by default; **GitHub** and **GitLab** are opt-in).

Use a task prompt that names the conversations or issues to check. Source tasks run in **Approval-required** mode. By default, the agent reads each source through the CLI or MCP server already installed on your machine, such as `slack-cli` or a Slack MCP server. Review each requested call before allowing it, and approve read-only checks only.

For Slack, you can optionally connect **Slack Socket Mode (Live)** from the **Open items** page using a Slack App-Level Token (`xapp-…` with `connections:write`) and User OAuth Token (`xoxp-…` with `im:history`, `mpim:history`, `channels:history`, `groups:history`, `users:read`, `channels:read`). In your Slack app settings, also enable **Event Subscriptions → Subscribe to events on behalf of users** for `message.im`, `message.mpim`, `message.channels`, and `message.groups`. Tokens are stored encrypted on the T3 Code server. While connected, T3 Code buffers matching DMs, direct mentions, and replies to tracked Slack threads in a local SQLite queue (pruned after 7 days) and passes them directly to tasks with **Use Slack live events** enabled instead of polling `slack-cli`.

To catch mentions of Slack user groups you belong to, add `usergroups:read` to the User OAuth Token scopes, reinstall the Slack app, and update the user token in Open items.

For Jira, enter the HTTPS origin of your Jira site, such as `https://jira.example.com`. Outlook uses `outlook.office.com` or `outlook.office365.com`.

A scheduled task adds items only after T3 Code verifies the reported source IDs and link. Disable or delete the task to stop adding items from that source. Items already on your list stay there until you close or dismiss them.

## Work through the list

- **Needs you** contains your next actions.
- **Waiting on others** contains replies, reviews, and approvals you are waiting for.
- **Maybe** contains reports with incomplete source proof. Confirm their direction or dismiss them. Maybe items do not increase the badge count.
- **Done** contains your closed-item history.

Open the source link to read the original message or issue. You can change an item's direction, snooze it until a date, mark it done, reopen it, or dismiss it. Reopen an item when the conversation becomes active again.

The badge counts needs-you items and waiting agents whose snooze has elapsed. It does not count waiting-on-others, Maybe, done, or currently snoozed items.

## Freshness and privacy

The list shows when each source last ran. If a run cannot start, its error appears under the source. Problems during a run appear in that run's thread. Items reported earlier stay visible.

All analysis runs on your T3 Code server through the scheduled agent and the CLI or MCP server calls you approve. Open items stores the short title, excerpt, source identifiers, and link needed for each follow-up; when Slack Socket Mode is connected, recent matching Slack message texts and links are also buffered temporarily on the server (and pruned after 7 days) until each opted-in task processes them.
