# Open items

Open items is a personal list of follow-ups across your T3 Code threads and connected sources. It helps you see what needs your attention, what is waiting on someone else, and what you have already closed. It does not send push notifications.

## Turn it on

In **Settings → General**, turn on **Open items** for the environment you want to use. On mobile, tap the checkmark next to **Settings**. On web and desktop, select **Open items** in the sidebar for a **Quick look**. Choose **Open full inbox** to see the full list over your current conversation.

If the shortcut is hidden on web or desktop, check **Open items** under **Settings → General → Sidebar → Navigation entries**. Hiding the shortcut keeps Open items enabled.

If you use several environments, choose **Open items on this device** in General settings or in **Settings → Environments** on mobile. Your list, badge and Open items notifications follow that choice. If the environment goes offline, reconnect or choose another. Existing combined lists stay combined until you choose an environment.

Choose the same environment on your phone and computer to share one list. Changing this setting doesn’t pause schedules or remove access to other environments. For strict separation, pair only the environment you want on that device.

T3 threads with agents waiting for an answer or approval appear automatically. On web and desktop, type in **Add a task** and press Enter to save it. Choose **+** to add details like a due date or project.

## Connect sources

On the web or desktop, go to **Open items → Set up sources**. If asked, choose the environment where your tools are installed. Use **Manage sources** to change an existing schedule. You can also start in **Settings → Scheduled tasks → New task → Send to Open items**.

Choose **Add source** and pick the services to check. Tell the agent which conversations or issues matter, then choose an interval or a fixed time. Use **Advanced** to change the name or model. Turn off **Enabled** before saving if you want to start later.

The agent uses the CLI or MCP server already installed and signed in on that environment. Review **Agent access** before saving. New schedules start with **Supervised** access when available, so a check may wait for your approval. Otherwise, choose a supported access level or another model. **Full access** allows commands and changes without asking. Existing schedules keep their access level.

### Add your own tool

Choose **Add source → Custom tool**. Give the source a name and enter the name of an installed CLI (for example, `my-tasks`) or an MCP tool (`mcp__server__tool`). Don’t enter a command line, password, or token. Under **What to look for**, describe the records to include, for example “Find incomplete tasks due today or overdue.” The tool must return a stable ID for each record.

Set **Account or list** to limit the check to a specific account or list. For clickable links, enter the HTTPS origin, such as `https://git.example.org`, without a path. Without an origin, the agent can report items without links. Changing the tool, account, or origin starts a new source. Renaming it keeps its history.

**Check source** is optional. It runs in **No project** on Codex. Use a trusted HTTPS MCP server with read-only credentials and set its `enabled_tools` to just the one read tool. T3 checks the tool’s read-only declaration but can’t enforce what the external server does. A check may use model credits and returns at most one sample without changing the schedule or your list. CLI and local MCP processes run only as part of the schedule. To inspect the first run, open its thread.

Mark custom items done yourself. A later check won’t close them just because a tool stopped returning them.

For Slack, you can optionally connect **Slack Socket Mode (Live)** from the **Open items** page using a Slack App-Level Token (`xapp-…` with `connections:write`) and User OAuth Token (`xoxp-…` with `im:history`, `mpim:history`, `channels:history`, `groups:history`, `users:read`, `channels:read`). In your Slack app settings, also enable **Event Subscriptions → Subscribe to events on behalf of users** for `message.im`, `message.mpim`, `message.channels`, and `message.groups`. Tokens are stored encrypted on the T3 Code server. While connected, T3 Code buffers matching DMs, direct mentions, and replies to tracked Slack threads in a local SQLite queue (pruned after 7 days) and passes them directly to tasks with **Use Slack live events** enabled instead of polling `slack-cli`.

To catch mentions of Slack user groups you belong to, add `usergroups:read` to the User OAuth Token scopes, reinstall the Slack app, and update the user token in Open items.

For Jira, enter the HTTPS origin of your Jira site, such as `https://jira.example.com`. Outlook uses `outlook.office.com` or `outlook.office365.com`.

T3 Code checks the source identifiers and any supplied link before adding an item. Each schedule tracks a Slack thread as one item. A later reply can move it to **Waiting on others**, **Needs you**, **In progress**, or **Done**. For example, if you ask for logs, the item waits for the other person. Unrelated comments don’t create more tasks.

Disable or delete the task to stop checking its sources. This keeps the items already on your list.

## Work through the list

On web and desktop, the sidebar badge, Quick look and the unfiltered **Inbox** count the same requests. New requests appear first. Agent approvals, finished work to review, items due now or today, uncertain reports and other unread requests also count. Select **Review findings** in Quick look to open the agent’s work.

**Blocked on you** means the agent needs an answer to continue. **Reply requested** means it can keep working. Expand a question in **Agent requests** to pick an option or type a reply, then choose **Send reply**. Approvals, sensitive requests and questions with several parts open in the thread.

When work is ready for review, the item shows the agent’s findings alongside any linked tickets, pull requests and available check results. **Done in T3** closes the inbox item only. The original ticket or pull request stays unchanged.

Expand **Earlier** to see older requests you’ve reviewed. This leaves the count unchanged. **All open** includes the backlog, work in progress, items waiting on others and snoozed items. **Done** shows closed items. Open **History & settings** for recent activity, daily reminders, inbox health and rules.

When available, open the source link to read the original message or issue. You can change an item's direction, snooze it until a date, mark it done, reopen it, or dismiss it. Reopen an item when the conversation becomes active again.

On mobile, the badge counts items that need you and agents waiting for you once their snooze has elapsed. Reports with incomplete source proof appear under **Maybe**. Confirm their direction or dismiss them.

## Freshness and privacy

The list shows when each source last ran. If a run cannot start, its error appears under the source. Problems during a run appear in that run's thread. Items reported earlier stay visible.

Analysis runs on your T3 Code server through the scheduled agent, with the permissions you choose. Open items stores the short title, excerpt, source identifiers, and any link needed for each follow-up; when Slack Socket Mode is connected, recent matching Slack message texts and links are also buffered temporarily on the server (and pruned after 7 days) until each opted-in task processes them.
