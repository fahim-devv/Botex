# Fortex Web Control Edition

## Requirements
- Node.js 18.17+
- Discord bot token and application ID
- Gemini API key is optional (only for AI commands)

## Install
```bash
npm install
cp .env.example .env
```
Fill `.env` with `DISCORD_TOKEN`, `CLIENT_ID`, and a strong `DASHBOARD_PASSWORD`.

## Discord Developer Portal
Enable **Message Content Intent** and **Server Members Intent** under Bot > Privileged Gateway Intents.
Invite with `bot` and `applications.commands` scopes. Give the bot only the permissions it needs: View Channels, Send Messages, Read Message History, Manage Messages (AutoMod/purge), Manage Channels (tickets), Kick Members and Ban Members.

## Run
```bash
npm start
```
Open `http://localhost:3000` or your hosting service URL and enter `DASHBOARD_PASSWORD`.

## Commands
- `&help [page]`, `/help`
- `&ping`, `/ping`
- `&ask <question>`, `/ask`
- `&ticket`, `/ticket`; close with `&close`
- `&ban @member [reason]`, `&kick @member [reason]`, `&purge 1-100`
- Dashboard custom commands: `&commandname` or `/cmd name:commandname`

## Dashboard features
Overview, command manager, connected servers, bot settings, AutoMod, welcome messages, ticket settings, announcements, and activity logs.

## Important
- Discord allows at most 100 registered global application commands. Fortex registers five built-in slash commands; custom commands run through `/cmd`.
- Data is stored in `data/`. On hosts with ephemeral storage, attach a persistent disk or data may reset on redeploy/restart.
- Keep `.env` private. Never commit your bot token or Gemini key to public GitHub.
- Custom commands are text responses only. Arbitrary JavaScript from a web dashboard is intentionally not executed because it can compromise your host.
