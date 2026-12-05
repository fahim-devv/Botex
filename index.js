require("dotenv").config();

const express = require("express");
const fs = require("fs");
const path = require("path");
const {
  Client, GatewayIntentBits, REST, Routes, SlashCommandBuilder,
  PermissionFlagsBits, ChannelType, EmbedBuilder
} = require("discord.js");

const REQUIRED = ["DISCORD_TOKEN", "CLIENT_ID", "DASHBOARD_PASSWORD"];
for (const key of REQUIRED) {
  if (!process.env[key]) {
    console.error(`Missing ${key}. Set it in your hosting environment.`);
    process.exit(1);
  }
}

const DATA_DIR = path.join(__dirname, "data");
const COMMANDS_FILE = path.join(DATA_DIR, "commands.json");
const LOG_FILE = path.join(DATA_DIR, "activity.json");
const SETTINGS_FILE = path.join(DATA_DIR, "settings.json");
fs.mkdirSync(DATA_DIR, { recursive: true });

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); }
  catch { return fallback; }
}
function writeJson(file, value) {
  const temp = `${file}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(value, null, 2));
  fs.renameSync(temp, file);
}
if (!fs.existsSync(COMMANDS_FILE)) writeJson(COMMANDS_FILE, []);
if (!fs.existsSync(LOG_FILE)) writeJson(LOG_FILE, []);
if (!fs.existsSync(SETTINGS_FILE)) writeJson(SETTINGS_FILE, {
  prefix: "&", welcomeEnabled: false, welcomeChannelId: "",
  welcomeMessage: "Welcome {user} to **{server}**!",
  automodEnabled: false, blockInvites: true, blockLinks: false,
  blockedWords: [], ticketCategoryId: "", ticketSupportRoleId: "",
  activityStatus: "online", activityText: "Fortex | &help"
});

const DEFAULT_SETTINGS = {
  prefix: "&", welcomeEnabled: false, welcomeChannelId: "",
  welcomeMessage: "Welcome {user} to **{server}**!",
  automodEnabled: false, blockInvites: true, blockLinks: false,
  blockedWords: [], ticketCategoryId: "", ticketSupportRoleId: "",
  activityStatus: "online", activityText: "Fortex | &help"
};
let settings = { ...DEFAULT_SETTINGS, ...readJson(SETTINGS_FILE, {}) };
let commands = readJson(COMMANDS_FILE, []);
if (!Array.isArray(commands)) commands = [];
let commandMap = new Map(commands.filter(x => x && typeof x.name === "string").map(x => [x.name.toLowerCase(), x]));
function saveCommands() {
  commands = [...commandMap.values()];
  writeJson(COMMANDS_FILE, commands);
}
function saveSettings() {
  writeJson(SETTINGS_FILE, settings);
}
function log(entry) {
  const logs = readJson(LOG_FILE, []);
  logs.unshift({ id: `${Date.now()}-${Math.random().toString(36).slice(2,8)}`, time: new Date().toISOString(), ...entry });
  writeJson(LOG_FILE, logs.slice(0, 500));
}
function errText(e) { return String(e?.message || e || "Unknown error").slice(0, 450); }
function cleanText(value, max = 1800) { return String(value ?? "").slice(0, max); }
function validName(name) { return /^[a-z0-9_-]{1,32}$/.test(name); }

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent
  ]
});

const app = express();
app.disable("x-powered-by");
app.use(express.json({ limit: "256kb" }));

function auth(req, res, next) {
  const supplied = req.get("x-dashboard-password");
  if (!supplied || supplied !== process.env.DASHBOARD_PASSWORD) {
    return res.status(401).json({ error: "Incorrect dashboard password." });
  }
  next();
}
app.get("/", (_req, res) => res.type("html").send(DASHBOARD_HTML));
app.get("/api/status", auth, (_req, res) => res.json({
  ready: client.isReady(), botTag: client.user?.tag || null,
  botId: client.user?.id || null, guildCount: client.guilds.cache.size,
  memberCount: client.guilds.cache.reduce((n, g) => n + (g.memberCount || 0), 0),
  customCommandCount: commandMap.size, uptime: client.uptime,
  websocketPing: client.ws.ping
}));
app.get("/api/guilds", auth, (_req, res) => res.json({
  guilds: [...client.guilds.cache.values()].map(g => ({
    id: g.id, name: g.name, memberCount: g.memberCount,
    ownerId: g.ownerId, icon: g.iconURL({ size: 64 })
  })).sort((a,b) => a.name.localeCompare(b.name))
}));
app.get("/api/commands", auth, (_req, res) => res.json({ commands: [...commandMap.values()] }));
app.get("/api/logs", auth, (_req, res) => res.json({ logs: readJson(LOG_FILE, []).slice(0, 200) }));
app.delete("/api/logs", auth, (_req, res) => { writeJson(LOG_FILE, []); res.json({ ok: true }); });
app.get("/api/settings", auth, (_req, res) => res.json({ settings }));
app.put("/api/settings", auth, (req, res) => {
  const b = req.body || {};
  const next = { ...settings };
  if (typeof b.prefix === "string" && /^[!#$%&*+?.-]$/.test(b.prefix)) next.prefix = b.prefix;
  for (const key of ["welcomeEnabled","automodEnabled","blockInvites","blockLinks"]) {
    if (typeof b[key] === "boolean") next[key] = b[key];
  }
  for (const key of ["welcomeChannelId","welcomeMessage","ticketCategoryId","ticketSupportRoleId","activityText"]) {
    if (typeof b[key] === "string") next[key] = b[key].slice(0, key === "welcomeMessage" ? 500 : 100);
  }
  if (["online","idle","dnd","invisible"].includes(b.activityStatus)) next.activityStatus = b.activityStatus;
  if (Array.isArray(b.blockedWords)) next.blockedWords = b.blockedWords.map(x => String(x).trim().toLowerCase()).filter(Boolean).slice(0, 50);
  settings = next; saveSettings();
  applyPresence();
  log({ kind:"dashboard", action:"settings-updated", status:"success" });
  res.json({ ok:true, settings });
});
app.post("/api/commands", auth, (req, res) => {
  const b = req.body || {};
  const name = String(b.name || "").trim().toLowerCase();
  const description = String(b.description || "").trim();
  const response = String(b.response || "").trim();
  if (!validName(name)) return res.status(400).json({ error:"Name must be 1-32 lowercase letters, numbers, _ or -." });
  if (!description || description.length > 100) return res.status(400).json({ error:"Description must be 1-100 characters." });
  if (!response || response.length > 1800) return res.status(400).json({ error:"Reply must be 1-1800 characters." });
  if (["help","ping","ask","cmd","ticket"].includes(name)) return res.status(400).json({ error:"That command name is reserved." });
  const existed = commandMap.has(name);
  commandMap.set(name, { name, description, response, updatedAt:new Date().toISOString() });
  saveCommands();
  log({ kind:"dashboard", action:existed ? "command-updated" : "command-created", command:name, status:"success" });
  res.json({ ok:true, message:`${existed ? "Updated" : "Created"} &${name}. Total custom commands: ${commandMap.size}` });
});
app.delete("/api/commands/:name", auth, (req, res) => {
  const name = String(req.params.name || "").toLowerCase();
  if (!commandMap.has(name)) return res.status(404).json({ error:"Command not found." });
  commandMap.delete(name); saveCommands();
  log({ kind:"dashboard", action:"command-deleted", command:name, status:"success" });
  res.json({ ok:true });
});
app.post("/api/announce", auth, async (req, res) => {
  try {
    const { guildId, channelId, message } = req.body || {};
    if (!guildId || !channelId || typeof message !== "string" || !message.trim() || message.length > 1900)
      return res.status(400).json({ error:"Choose a server, channel and message (max 1900 characters)." });
    const guild = await client.guilds.fetch(guildId);
    const channel = await guild.channels.fetch(channelId);
    if (!channel?.isTextBased() || !channel.send) return res.status(400).json({ error:"That is not a text channel." });
    await channel.send({ content:message });
    log({ kind:"dashboard", action:"announcement-sent", guild:guild.name, guildId, channelId, status:"success" });
    res.json({ ok:true });
  } catch (e) { res.status(400).json({ error:errText(e) }); }
});
app.get("/api/channels/:guildId", auth, async (req, res) => {
  try {
    const guild = await client.guilds.fetch(req.params.guildId);
    const channels = await guild.channels.fetch();
    res.json({ channels:[...channels.values()].filter(c => c && c.isTextBased()).map(c => ({ id:c.id, name:c.name })) });
  } catch (e) { res.status(400).json({ error:errText(e) }); }
});

function applyPresence() {
  if (!client.user) return;
  const status = settings.activityStatus === "invisible" ? "invisible" : settings.activityStatus;
  client.user.setPresence({
    status,
    activities: settings.activityText ? [{ name:settings.activityText }] : []
  });
}
function helpText(page = 1) {
  const list = [...commandMap.values()].sort((a,b) => a.name.localeCompare(b.name));
  const size = 20, pages = Math.max(1, Math.ceil(list.length / size));
  const p = Math.min(Math.max(1, Number(page) || 1), pages);
  const rows = list.slice((p-1)*size, p*size).map(c => `• \`${settings.prefix}${c.name}\` — ${c.description}`);
  return [
    "**⚡ FORTEX COMMAND CENTER**",
    `Prefix: \`${settings.prefix}\` | Custom commands: **${list.length}**`,
    "",
    "**Built-in commands**",
    `\`${settings.prefix}help [page]\` — Show commands`,
    `\`${settings.prefix}ping\` — Bot latency`,
    `\`${settings.prefix}ask <question>\` — Ask Gemini AI`,
    `\`${settings.prefix}ticket\` — Create a support ticket`,
    `\`/cmd name:<command>\` — Run a custom command`,
    "",
    `**Custom commands — Page ${p}/${pages}**`,
    ...(rows.length ? rows : ["No custom commands yet."]),
    "",
    `Next page: \`${settings.prefix}help ${Math.min(p+1,pages)}\``
  ].join("\n").slice(0, 1950);
}
async function askGemini(question) {
  if (!process.env.GEMINI_API_KEY) return "AI is not configured. Add GEMINI_API_KEY to your hosting environment.";
  const model = process.env.GEMINI_MODEL || "gemini-2.5-flash";
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const r = await fetch(url, {
    method:"POST",
    headers:{ "Content-Type":"application/json", "x-goog-api-key":process.env.GEMINI_API_KEY },
    body:JSON.stringify({ contents:[{ parts:[{ text:question.slice(0,8000) }] }] })
  });
  const data = await r.json();
  if (!r.ok) throw new Error(data.error?.message || "Gemini request failed");
  return (data.candidates?.[0]?.content?.parts || []).map(p => p.text || "").join("") || "No response generated.";
}
async function sendReply(message, text) {
  const safe = cleanText(text, 1900) || "No response.";
  return message.reply({ content:safe, allowedMentions:{ parse:[] } });
}
async function createTicket(message) {
  if (!message.guild) return sendReply(message, "Tickets can only be created in a server.");
  const existing = message.guild.channels.cache.find(c => c.name === `ticket-${message.author.id}`);
  if (existing) return sendReply(message, `You already have a ticket: ${existing}`);
  const perms = [
    { id:message.guild.roles.everyone.id, deny:[PermissionFlagsBits.ViewChannel] },
    { id:message.author.id, allow:[PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.ReadMessageHistory] }
  ];
  if (settings.ticketSupportRoleId && message.guild.roles.cache.has(settings.ticketSupportRoleId)) {
    perms.push({ id:settings.ticketSupportRoleId, allow:[PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.ReadMessageHistory] });
  }
  const channel = await message.guild.channels.create({
    name:`ticket-${message.author.id}`,
    type:ChannelType.GuildText,
    parent:settings.ticketCategoryId && message.guild.channels.cache.has(settings.ticketCategoryId) ? settings.ticketCategoryId : undefined,
    permissionOverwrites:perms,
    topic:`Support ticket for ${message.author.tag} (${message.author.id})`
  });
  await channel.send({ content:`Welcome ${message.author}! Support will be with you soon. Use \`${settings.prefix}close\` to close this ticket.` });
  return sendReply(message, `Your ticket is ready: ${channel}`);
}
async function moderateMessage(message) {
  if (!settings.automodEnabled || !message.guild || message.member?.permissions.has(PermissionFlagsBits.ManageMessages)) return false;
  const content = message.content.toLowerCase();
  const invite = /(?:discord\.gg\/|discord(?:app)?\.com\/invite\/)/i.test(content);
  const link = /https?:\/\/\S+/i.test(content);
  const blocked = settings.blockedWords.some(word => word && content.includes(word));
  if ((settings.blockInvites && invite) || (settings.blockLinks && link) || blocked) {
    try { await message.delete(); } catch {}
    try { await message.author.send(`Your message was removed in **${message.guild.name}** by Fortex AutoMod.`); } catch {}
    log({ kind:"automod", action:"message-removed", user:message.author.tag, guild:message.guild.name, guildId:message.guildId, status:"success" });
    return true;
  }
  return false;
}
async function prefixModeration(message, cmd, args) {
  if (!message.guild) return sendReply(message, "This command only works in a server.");
  const member = message.member;
  const target = message.mentions.members.first();
  if (cmd === "ban" || cmd === "kick") {
    const permission = cmd === "ban" ? PermissionFlagsBits.BanMembers : PermissionFlagsBits.KickMembers;
    if (!member.permissions.has(permission)) return sendReply(message, "You do not have permission.");
    if (!target) return sendReply(message, `Mention a member: ${settings.prefix}${cmd} @member [reason]`);
    const reason = args.slice(1).join(" ") || `${cmd} by ${message.author.tag}`;
    if (cmd === "ban") await target.ban({ reason }); else await target.kick(reason);
    log({ kind:"moderation", action:`member-${cmd}`, user:message.author.tag, target:target.user.tag, guild:message.guild.name, status:"success" });
    return sendReply(message, `${target.user.tag} ${cmd}ned successfully.`);
  }
  if (cmd === "purge") {
    if (!member.permissions.has(PermissionFlagsBits.ManageMessages)) return sendReply(message, "You need Manage Messages.");
    const amount = Math.min(100, Math.max(1, Number(args[0]) || 0));
    if (!amount) return sendReply(message, `Usage: ${settings.prefix}purge 1-100`);
    const deleted = await message.channel.bulkDelete(amount, true);
    return sendReply(message, `Deleted ${deleted.size} messages.`);
  }
  if (cmd === "close") {
    if (!message.channel.name.startsWith("ticket-")) return sendReply(message, "This is not a ticket channel.");
    if (!message.member.permissions.has(PermissionFlagsBits.ManageChannels) && !message.channel.name.endsWith(message.author.id))
      return sendReply(message, "Only the ticket owner or staff can close this ticket.");
    await sendReply(message, "Ticket will close in 3 seconds.");
    setTimeout(() => message.channel.delete("Ticket closed").catch(() => {}), 3000);
  }
}
const slashCommands = [
  new SlashCommandBuilder().setName("ping").setDescription("Check Fortex latency"),
  new SlashCommandBuilder().setName("help").setDescription("Show Fortex commands")
    .addIntegerOption(o => o.setName("page").setDescription("Help page").setMinValue(1)),
  new SlashCommandBuilder().setName("ask").setDescription("Ask Fortex AI")
    .addStringOption(o => o.setName("question").setDescription("Your question").setRequired(true).setMaxLength(1000)),
  new SlashCommandBuilder().setName("cmd").setDescription("Run any custom command")
    .addStringOption(o => o.setName("name").setDescription("Custom command name").setRequired(true))
    .addStringOption(o => o.setName("text").setDescription("Optional text").setMaxLength(1000)),
  new SlashCommandBuilder().setName("ticket").setDescription("Create a private support ticket")
];
async function registerCommands() {
  const rest = new REST({ version:"10" }).setToken(process.env.DISCORD_TOKEN);
  await rest.put(Routes.applicationCommands(process.env.CLIENT_ID), { body:slashCommands.map(c => c.toJSON()) });
}
async function runSlash(interaction) {
  const name = interaction.commandName;
  await interaction.deferReply({ ephemeral:name === "ticket" });
  try {
    if (name === "ping") return interaction.editReply(`Pong! 🏓 ${client.ws.ping}ms | ${commandMap.size} custom commands`);
    if (name === "help") return interaction.editReply(helpText(interaction.options.getInteger("page") || 1));
    if (name === "ask") return interaction.editReply((await askGemini(interaction.options.getString("question", true))).slice(0,1900));
    if (name === "ticket") {
      if (!interaction.guild) return interaction.editReply("Use this in a server.");
      const fakeMessage = { guild:interaction.guild, author:interaction.user, member:interaction.member, reply:async payload => interaction.editReply(typeof payload === "string" ? payload : payload.content) };
      const existing = interaction.guild.channels.cache.find(c => c.name === `ticket-${interaction.user.id}`);
      if (existing) return interaction.editReply(`You already have a ticket: ${existing}`);
      const overwrites = [
        { id:interaction.guild.roles.everyone.id, deny:[PermissionFlagsBits.ViewChannel] },
        { id:interaction.user.id, allow:[PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.ReadMessageHistory] }
      ];
      if (settings.ticketSupportRoleId && interaction.guild.roles.cache.has(settings.ticketSupportRoleId))
        overwrites.push({ id:settings.ticketSupportRoleId, allow:[PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.ReadMessageHistory] });
      const channel = await interaction.guild.channels.create({
        name:`ticket-${interaction.user.id}`, type:ChannelType.GuildText,
        parent:settings.ticketCategoryId && interaction.guild.channels.cache.has(settings.ticketCategoryId) ? settings.ticketCategoryId : undefined,
        permissionOverwrites:overwrites
      });
      await channel.send(`Welcome <@${interaction.user.id}>! Support will be with you soon. Use \`${settings.prefix}close\` to close this ticket.`);
      return interaction.editReply(`Ticket created: ${channel}`);
    }
    if (name === "cmd") {
      const key = interaction.options.getString("name", true).toLowerCase();
      const item = commandMap.get(key);
      if (!item) return interaction.editReply(`Custom command \`${key}\` not found.`);
      return interaction.editReply(item.response.slice(0,1900));
    }
  } catch (e) {
    log({ kind:"command", command:name, user:interaction.user.tag, status:"error", error:errText(e) });
    return interaction.editReply(`Command failed: ${errText(e)}`.slice(0,1900));
  }
}
client.on("messageCreate", async message => {
  if (message.author.bot) return;
  try {
    if (await moderateMessage(message)) return;
    if (!message.content.startsWith(settings.prefix)) return;
    const parts = message.content.slice(settings.prefix.length).trim().split(/\s+/);
    const cmd = (parts.shift() || "").toLowerCase();
    if (!cmd) return;
    if (cmd === "help") return sendReply(message, helpText(parts[0] || 1));
    if (cmd === "ping") return sendReply(message, `Pong! 🏓 ${client.ws.ping}ms | ${commandMap.size} custom commands`);
    if (cmd === "ask") return sendReply(message, (await askGemini(parts.join(" "))).slice(0,1900));
    if (cmd === "ticket") return createTicket(message);
    if (["ban","kick","purge","close"].includes(cmd)) return prefixModeration(message, cmd, parts);
    const custom = commandMap.get(cmd);
    if (custom) {
      log({ kind:"prefix-command", command:cmd, user:message.author.tag, guild:message.guild?.name || "DM", status:"success" });
      return sendReply(message, custom.response);
    }
  } catch (e) {
    log({ kind:"prefix-command", command:message.content.slice(0,40), user:message.author.tag, status:"error", error:errText(e) });
    return sendReply(message, `Command failed: ${errText(e)}`);
  }
});
client.on("interactionCreate", async interaction => {
  if (interaction.isChatInputCommand()) await runSlash(interaction);
});
client.on("guildCreate", g => log({ kind:"server", action:"bot-added", guild:g.name, guildId:g.id, status:"success" }));
client.on("guildDelete", g => log({ kind:"server", action:"bot-removed", guild:g.name, guildId:g.id, status:"info" }));
client.on("guildMemberAdd", async member => {
  if (!settings.welcomeEnabled || !settings.welcomeChannelId) return;
  try {
    const channel = await member.guild.channels.fetch(settings.welcomeChannelId);
    if (channel?.isTextBased()) {
      const content = settings.welcomeMessage.replaceAll("{user}", `<@${member.id}>`).replaceAll("{server}", member.guild.name);
      await channel.send({ content, allowedMentions:{ users:[member.id] } });
    }
  } catch (e) { log({ kind:"welcome", status:"error", error:errText(e) }); }
});
client.once("ready", async () => {
  console.log(`Fortex online as ${client.user.tag}`);
  applyPresence();
  log({ kind:"system", action:"bot-started", bot:client.user.tag, status:"success" });
  try { await registerCommands(); log({ kind:"system", action:"slash-commands-registered", status:"success" }); }
  catch (e) { console.error("Slash registration failed:", e); log({ kind:"system", action:"slash-registration-failed", status:"error", error:errText(e) }); }
});
client.on("error", e => { console.error(e); log({ kind:"system", action:"discord-error", status:"error", error:errText(e) }); });

const PORT = Number(process.env.PORT || 3000);
app.listen(PORT, () => console.log(`Fortex dashboard listening on ${PORT}`));
client.login(process.env.DISCORD_TOKEN).catch(e => { console.error("Discord login failed:", e); log({ kind:"system", action:"login-failed", status:"error", error:errText(e) }); });

const DASHBOARD_HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Fortex • Web Control</title>
<style>
:root{--bg:#080a12;--panel:#111522;--panel2:#171c2d;--line:#292f43;--text:#f4f5fb;--muted:#929bb1;--red:#ef334b;--red2:#9d142b;--green:#42d392}
*{box-sizing:border-box}body{margin:0;background:radial-gradient(ellipse at 15% 0%,#31101b 0,transparent 36%),var(--bg);color:var(--text);font:14px Inter,system-ui,Arial}
button,input,textarea,select{font:inherit}button{cursor:pointer;border:0;border-radius:10px;padding:11px 15px;color:white;background:linear-gradient(135deg,var(--red),var(--red2));font-weight:700}
button.ghost{background:#22283a;border:1px solid var(--line)}button.danger{background:#7d2030}.wrap{display:grid;grid-template-columns:245px 1fr;min-height:100vh}
aside{background:#0c0f19;border-right:1px solid var(--line);padding:24px 15px;position:sticky;top:0;height:100vh}
.brand{font-size:21px;font-weight:900;letter-spacing:.5px;margin:5px 10px 4px}.brand span{color:var(--red)}.sub{color:var(--muted);font-size:11px;margin:0 10px 28px}
.nav button{width:100%;text-align:left;margin:4px 0;background:transparent;color:#aeb6c9;border:1px solid transparent}.nav button.active,.nav button:hover{background:#26131c;color:white;border-color:#5b2635}
.sidefoot{position:absolute;bottom:20px;left:22px;color:#707b92;font-size:11px}
main{padding:28px;max-width:1500px;width:100%;margin:auto}.top{display:flex;justify-content:space-between;align-items:center;gap:15px;margin-bottom:22px}.eyebrow{color:#ff6679;text-transform:uppercase;letter-spacing:2px;font-size:10px;font-weight:800}.top h1{margin:4px 0;font-size:27px}.muted{color:var(--muted)}.pill{padding:7px 11px;border:1px solid var(--line);border-radius:99px;color:#cbd2e2;background:#111522}
.page{display:none}.page.active{display:block}.cards{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:13px;margin-bottom:16px}.card{background:linear-gradient(145deg,#151a29,#101421);border:1px solid var(--line);border-radius:16px;padding:18px;box-shadow:0 12px 35px #0002;margin-bottom:15px}.statlabel{color:var(--muted);font-size:12px}.statnum{font-size:26px;font-weight:850;margin-top:8px}.statfoot{font-size:11px;color:#ff7182;margin-top:5px}.sectionhead{display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:14px}.sectionhead h2{margin:0;font-size:16px}.grid2{display:grid;grid-template-columns:1fr 1fr;gap:15px}.field{margin:12px 0}.field label{display:block;color:#aeb8cc;font-size:12px;margin-bottom:7px}input,textarea,select{width:100%;background:#090e19;border:1px solid #30394f;border-radius:10px;padding:12px;color:white;outline:none}input:focus,textarea:focus,select:focus{border-color:var(--red)}textarea{min-height:105px;resize:vertical}.row{display:flex;gap:10px}.row>*{flex:1;min-width:0}.toggle{display:flex;align-items:center;justify-content:space-between;padding:12px 0;border-bottom:1px solid #252c3e}.toggle input{width:18px;accent-color:var(--red)}.item{border-top:1px solid #252c3e;padding:13px 0;overflow-wrap:anywhere}.item:first-child{border-top:0}.tag{font-size:10px;color:#ff8c9b;background:#3a1722;border-radius:99px;padding:4px 8px}.good{color:var(--green)}.bad{color:#ff7486}.tiny{font-size:11px}.empty{padding:20px;text-align:center;color:var(--muted)}.actions{display:flex;gap:8px;flex-wrap:wrap}.actions button{padding:8px 11px;font-size:12px}.hidden{display:none!important}
@media(max-width:850px){.wrap{display:block}aside{height:auto;position:relative;padding:15px;border-right:0;border-bottom:1px solid var(--line)}.nav{display:flex;overflow:auto}.nav button{white-space:nowrap;width:auto}.sidefoot{display:none}main{padding:17px}.cards{grid-template-columns:repeat(2,1fr)}.grid2{grid-template-columns:1fr}.top h1{font-size:22px}}
@media(max-width:430px){.cards{grid-template-columns:1fr 1fr}.card{padding:14px}.row{display:block}}
</style></head><body>
<div class="wrap"><aside><div class="brand">⚡ FORTEX<span>.</span></div><div class="sub">ULTIMATE WEB CONTROL</div>
<div class="nav">
<button class="active" data-page="overview">◈ Overview</button><button data-page="commands">⌘ Commands</button><button data-page="servers">▣ Servers</button><button data-page="settings">⚙ Settings</button><button data-page="announce">➤ Announcements</button><button data-page="logs">≋ Activity Logs</button>
</div><div class="sidefoot">FORTEX WEB CONTROL • v2.0</div></aside>
<main><div class="top"><div><div class="eyebrow">Control panel / dashboard</div><h1 id="pageTitle">Overview</h1><div class="muted">Manage your Discord bot from one place.</div></div><div class="row" style="align-items:center;flex:0 1 360px"><span id="connection" class="pill">● Disconnected</span><button class="ghost" onclick="refreshAll()">↻ Refresh</button></div></div>
<div class="card" id="loginCard"><div class="sectionhead"><h2>Secure dashboard access</h2><span class="tag">PRIVATE</span></div><div class="row"><input id="password" type="password" placeholder="Enter DASHBOARD_PASSWORD"><button onclick="connect()">Unlock dashboard</button></div><div id="loginMsg" class="muted tiny" style="margin-top:9px">Your password is sent only to this bot's dashboard API.</div></div>
<section class="page active" id="overview"><div class="cards">
<div class="card"><div class="statlabel">BOT STATUS</div><div class="statnum" id="statBot">Offline</div><div class="statfoot" id="botTag">Waiting for connection</div></div>
<div class="card"><div class="statlabel">CONNECTED SERVERS</div><div class="statnum" id="statGuilds">—</div><div class="statfoot">Discord guilds</div></div>
<div class="card"><div class="statlabel">CUSTOM COMMANDS</div><div class="statnum" id="statCommands">—</div><div class="statfoot">Unlimited prefix commands via &</div></div>
<div class="card"><div class="statlabel">WEBSOCKET PING</div><div class="statnum" id="statPing">—</div><div class="statfoot">Discord gateway latency</div></div>
</div><div class="grid2"><div class="card"><div class="sectionhead"><h2>Quick actions</h2></div><div class="actions"><button onclick="showPage('commands')">＋ New command</button><button class="ghost" onclick="showPage('settings')">⚙ Configure bot</button><button class="ghost" onclick="showPage('announce')">Send announcement</button></div></div>
<div class="card"><div class="sectionhead"><h2>System information</h2></div><div class="item">Bot ID <b id="botId">—</b></div><div class="item">Uptime <b id="uptime">—</b></div><div class="item">Total members <b id="memberCount">—</b></div></div></div></section>
<section class="page" id="commands"><div class="grid2"><div class="card"><div class="sectionhead"><h2>Create / edit command</h2><span class="tag">PREFIX + /CMD</span></div><div class="field"><label>Command name</label><input id="cmdName" maxlength="32" placeholder="hello"></div><div class="field"><label>Description</label><input id="cmdDesc" maxlength="100" placeholder="A friendly greeting"></div><div class="field"><label>Reply message</label><textarea id="cmdReply" maxlength="1800" placeholder="Hello from Fortex!"></textarea></div><div class="actions"><button onclick="saveCommand()">Save command</button><button class="ghost" onclick="clearCommandForm()">Clear</button></div><div id="cmdMsg" class="tiny muted"></div></div>
<div class="card"><div class="sectionhead"><h2>Command guide</h2></div><p class="muted">Create as many custom text commands as your storage allows. Discord limits registered slash commands, so Fortex keeps custom commands in its own command store.</p><div class="item"><b>&hello</b><div class="muted tiny">Run a prefix command</div></div><div class="item"><b>/cmd name:hello</b><div class="muted tiny">Run a custom command using slash commands</div></div><div class="item"><b>&help 2</b><div class="muted tiny">Browse command pages</div></div></div></div>
<div class="card"><div class="sectionhead"><h2>Custom command library</h2><span class="tag" id="cmdTotal">0 COMMANDS</span></div><input id="cmdSearch" placeholder="Search commands..." oninput="renderCommands()"><div id="commandList" class="muted" style="margin-top:10px">Connect to load commands.</div></div></section>
<section class="page" id="servers"><div class="card"><div class="sectionhead"><h2>Connected Discord servers</h2><button class="ghost" onclick="loadGuilds()">Refresh</button></div><div id="guildList" class="muted">Connect to load servers.</div></div></section>
<section class="page" id="settings"><div class="grid2"><div class="card"><div class="sectionhead"><h2>General settings</h2></div><div class="field"><label>Prefix (one character)</label><input id="prefix" maxlength="1" value="&"></div><div class="field"><label>Bot activity text</label><input id="activityText" maxlength="100"></div><div class="field"><label>Bot status</label><select id="activityStatus"><option value="online">Online</option><option value="idle">Idle</option><option value="dnd">Do Not Disturb</option><option value="invisible">Invisible</option></select></div></div>
<div class="card"><div class="sectionhead"><h2>Auto moderation</h2><span class="tag">AUTOMOD</span></div><div class="toggle">Enable AutoMod <input type="checkbox" id="automodEnabled"></div><div class="toggle">Block Discord invites <input type="checkbox" id="blockInvites"></div><div class="toggle">Block external links <input type="checkbox" id="blockLinks"></div><div class="field"><label>Blocked words (comma separated)</label><input id="blockedWords" placeholder="word1, word2"></div><p class="tiny muted">AutoMod deletes matching messages from members who do not have Manage Messages permission. Make sure the bot has Manage Messages.</p></div>
<div class="card"><div class="sectionhead"><h2>Welcome system</h2></div><div class="toggle">Enable welcome messages <input type="checkbox" id="welcomeEnabled"></div><div class="field"><label>Welcome channel ID</label><input id="welcomeChannelId" placeholder="Discord channel ID"></div><div class="field"><label>Welcome message</label><textarea id="welcomeMessage" placeholder="Welcome {user} to {server}!"></textarea></div><p class="tiny muted">Placeholders: {user} and {server}. Enable Server Members Intent in Discord Developer Portal.</p></div>
<div class="card"><div class="sectionhead"><h2>Ticket system</h2></div><div class="field"><label>Ticket category ID (optional)</label><input id="ticketCategoryId" placeholder="Category ID"></div><div class="field"><label>Support role ID (optional)</label><input id="ticketSupportRoleId" placeholder="Role ID"></div><p class="tiny muted">Members can create private tickets using &ticket or /ticket. Close with &close.</p></div></div>
<div class="card"><button onclick="saveSettings()">Save all settings</button><span id="settingsMsg" class="muted tiny" style="margin-left:10px"></span></div></section>
<section class="page" id="announce"><div class="card"><div class="sectionhead"><h2>Server announcement</h2><span class="tag">WEB CONTROL</span></div><div class="field"><label>Server</label><select id="announceGuild" onchange="loadChannels()"><option value="">Select a server</option></select></div><div class="field"><label>Text channel</label><select id="announceChannel"><option value="">Select a channel</option></select></div><div class="field"><label>Announcement message</label><textarea id="announceText" maxlength="1900" placeholder="Write your announcement..."></textarea></div><button onclick="sendAnnouncement()">Send announcement</button><span id="announceMsg" class="muted tiny" style="margin-left:10px"></span><p class="tiny muted">The bot needs permission to view and send messages in the selected channel. This sends immediately.</p></div></section>
<section class="page" id="logs"><div class="card"><div class="sectionhead"><h2>Activity & execution logs</h2><div class="actions"><button class="ghost" onclick="loadLogs()">Refresh</button><button class="danger" onclick="clearLogs()">Clear logs</button></div></div><div id="logList" class="muted">Connect to load logs.</div></div></section>
</main></div>
<script>
const $=id=>document.getElementById(id);let connected=false,commands=[],guilds=[];
function headers(){return {'Content-Type':'application/json','x-dashboard-password':$('password').value}}
async function api(url,opt={}){const r=await fetch(url,{...opt,headers:{...headers(),...(opt.headers||{})}});let d={};try{d=await r.json()}catch{}if(!r.ok)throw Error(d.error||'Request failed');return d}
function showPage(id){document.querySelectorAll('.page').forEach(x=>x.classList.toggle('active',x.id===id));document.querySelectorAll('.nav button').forEach(x=>x.classList.toggle('active',x.dataset.page===id));$('pageTitle').textContent=id[0].toUpperCase()+id.slice(1)}
document.querySelectorAll('.nav button').forEach(b=>b.onclick=()=>showPage(b.dataset.page));
function duration(ms){if(!ms)return '—';let s=Math.floor(ms/1000),h=Math.floor(s/3600),m=Math.floor(s%3600/60);return \`\${h}h \${m}m\`}
async function connect(){try{const d=await api('/api/status');connected=true;$('connection').textContent='● Connected';$('connection').className='pill good';$('loginMsg').textContent='Access granted.';$('statBot').textContent=d.ready?'ONLINE':'STARTING';$('botTag').textContent=d.botTag||'Bot not ready';$('statGuilds').textContent=d.guildCount;$('statCommands').textContent=d.customCommandCount;$('statPing').textContent=(d.websocketPing??'—')+' ms';$('botId').textContent=d.botId||'—';$('uptime').textContent=duration(d.uptime);$('memberCount').textContent=d.memberCount;await Promise.all([loadCommands(),loadGuilds(),loadLogs(),loadSettings()]);$('loginCard').classList.add('hidden')}catch(e){$('loginMsg').textContent=e.message;$('loginMsg').className='bad tiny'}}
async function refreshAll(){if(!connected)return connect();try{const d=await api('/api/status');$('statBot').textContent=d.ready?'ONLINE':'STARTING';$('botTag').textContent=d.botTag||'Bot not ready';$('statGuilds').textContent=d.guildCount;$('statCommands').textContent=d.customCommandCount;$('statPing').textContent=(d.websocketPing??'—')+' ms';$('uptime').textContent=duration(d.uptime);await Promise.all([loadCommands(),loadGuilds(),loadLogs()])}catch(e){alert(e.message)}}
async function loadCommands(){const d=await api('/api/commands');commands=d.commands;renderCommands();$('cmdTotal').textContent=commands.length+' COMMANDS';$('statCommands').textContent=commands.length}
function renderCommands(){const q=($('cmdSearch').value||'').toLowerCase(),list=commands.filter(c=>c.name.includes(q)||c.description.toLowerCase().includes(q));$('commandList').innerHTML='';if(!list.length){$('commandList').innerHTML='<div class="empty">No matching commands.</div>';return}list.forEach(c=>{const div=document.createElement('div');div.className='item';const b=document.createElement('b');b.textContent='&'+c.name+' — '+c.description;const p=document.createElement('p');p.className='muted tiny';p.textContent='Updated: '+new Date(c.updatedAt).toLocaleString();const preview=document.createElement('div');preview.className='tiny muted';preview.textContent=c.response;const actions=document.createElement('div');actions.className='actions';const edit=document.createElement('button');edit.className='ghost';edit.textContent='Edit';edit.onclick=()=>{$('cmdName').value=c.name;$('cmdDesc').value=c.description;$('cmdReply').value=c.response;showPage('commands');window.scrollTo({top:0,behavior:'smooth'})};const del=document.createElement('button');del.className='danger';del.textContent='Delete';del.onclick=async()=>{if(!confirm('Delete &'+c.name+'?'))return;try{await api('/api/commands/'+encodeURIComponent(c.name),{method:'DELETE'});await loadCommands()}catch(e){alert(e.message)}};actions.append(edit,del);div.append(b,p,preview,actions);$('commandList').append(div)})}
function clearCommandForm(){$('cmdName').value='';$('cmdDesc').value='';$('cmdReply').value=''}
async function saveCommand(){try{const d=await api('/api/commands',{method:'POST',body:JSON.stringify({name:$('cmdName').value,description:$('cmdDesc').value,response:$('cmdReply').value})});$('cmdMsg').textContent=d.message;clearCommandForm();await loadCommands()}catch(e){$('cmdMsg').textContent=e.message}}
async function loadGuilds(){const d=await api('/api/guilds');guilds=d.guilds;$('guildList').innerHTML='';$('announceGuild').innerHTML='<option value="">Select a server</option>';if(!guilds.length)$('guildList').textContent='Bot is not in any servers.';guilds.forEach(g=>{const op=document.createElement('option');op.value=g.id;op.textContent=g.name;$('announceGuild').append(op);const div=document.createElement('div');div.className='item';const b=document.createElement('b');b.textContent=g.name;const p=document.createElement('div');p.className='muted tiny';p.textContent=\`\${g.memberCount??'—'} members • ID \${g.id} • Owner \${g.ownerId}\`;div.append(b,p);$('guildList').append(div)})}
async function loadChannels(){const id=$('announceGuild').value;$('announceChannel').innerHTML='<option value="">Loading...</option>';if(!id){$('announceChannel').innerHTML='<option value="">Select a channel</option>';return}try{const d=await api('/api/channels/'+id);$('announceChannel').innerHTML='<option value="">Select a channel</option>';d.channels.forEach(c=>{const o=document.createElement('option');o.value=c.id;o.textContent='#'+c.name;$('announceChannel').append(o)})}catch(e){$('announceChannel').innerHTML='<option value="">Could not load channels</option>'}}
async function sendAnnouncement(){try{await api('/api/announce',{method:'POST',body:JSON.stringify({guildId:$('announceGuild').value,channelId:$('announceChannel').value,message:$('announceText').value})});$('announceMsg').textContent='Announcement sent.';$('announceText').value=''}catch(e){$('announceMsg').textContent=e.message}}
async function loadSettings(){const d=await api('/api/settings'),s=d.settings;for(const k of ['prefix','activityText','activityStatus','welcomeChannelId','welcomeMessage','ticketCategoryId','ticketSupportRoleId'])$(k).value=s[k]||'';for(const k of ['automodEnabled','blockInvites','blockLinks','welcomeEnabled'])$(k).checked=!!s[k];$('blockedWords').value=(s.blockedWords||[]).join(', ')}
async function saveSettings(){try{const body={prefix:$('prefix').value,activityText:$('activityText').value,activityStatus:$('activityStatus').value,welcomeChannelId:$('welcomeChannelId').value,welcomeMessage:$('welcomeMessage').value,ticketCategoryId:$('ticketCategoryId').value,ticketSupportRoleId:$('ticketSupportRoleId').value,automodEnabled:$('automodEnabled').checked,blockInvites:$('blockInvites').checked,blockLinks:$('blockLinks').checked,welcomeEnabled:$('welcomeEnabled').checked,blockedWords:$('blockedWords').value.split(',').map(x=>x.trim()).filter(Boolean)};await api('/api/settings',{method:'PUT',body:JSON.stringify(body)});$('settingsMsg').textContent='Settings saved successfully.'}catch(e){$('settingsMsg').textContent=e.message}}
async function loadLogs(){const d=await api('/api/logs');$('logList').innerHTML='';if(!d.logs.length){$('logList').innerHTML='<div class="empty">No activity recorded yet.</div>';return}d.logs.forEach(l=>{const div=document.createElement('div');div.className='item';const b=document.createElement('b');b.textContent=(l.status||'INFO').toUpperCase()+' — '+(l.action||l.command||l.kind||'Event');const p=document.createElement('p');p.className='muted tiny';p.textContent=new Date(l.time).toLocaleString()+' • '+(l.user||'System')+' • '+(l.guild||'—');const extra=document.createElement('div');extra.className='tiny';extra.textContent=[l.command?'Command: '+l.command:'',l.target?'Target: '+l.target:'',l.error?'Error: '+l.error:''].filter(Boolean).join(' | ');div.append(b,p,extra);$('logList').append(div)})}
async function clearLogs(){if(!confirm('Clear all activity logs?'))return;try{await api('/api/logs',{method:'DELETE'});await loadLogs()}catch(e){alert(e.message)}}
</script></body></html>`;
