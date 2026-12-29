import { z } from 'zod';
import { getDb } from '../../db/mongo.js';

// One public identifier per game, including titles with several executable aliases.
export const desktopGames = [
  { id: "among us", title: "Among Us" },
  { id: "r5apex", title: "Apex Legends" },
  { id: "bg3", title: "Baldur's Gate 3" },
  { id: "beamng.drive.x64", title: "BeamNG.drive" },
  { id: "cs2", title: "Counter-Strike 2" },
  { id: "cyberpunk2077", title: "Cyberpunk 2077" },
  { id: "dota2", title: "Dota 2" },
  { id: "eldenring", title: "Elden Ring" },
  { id: "eurotrucks2", title: "Euro Truck Simulator 2" },
  { id: "factorio", title: "Factorio" },
  { id: "fortniteclient-win64-shipping", title: "Fortnite" },
  { id: "gta5", title: "Grand Theft Auto V" },
  { id: "gta5_enhanced", title: "Grand Theft Auto V Enhanced" },
  { id: "hades", title: "Hades" },
  { id: "hades2", title: "Hades II" },
  { id: "hl2", title: "Half-Life 2" },
  { id: "hollow_knight", title: "Hollow Knight" },
  { id: "league of legends", title: "League of Legends" },
  { id: "left4dead2", title: "Left 4 Dead 2" },
  { id: "minecraft.windows", title: "Minecraft" },
  { id: "overwatch", title: "Overwatch 2" },
  { id: "tslgame", title: "PUBG: Battlegrounds" },
  { id: "portal2", title: "Portal 2" },
  { id: "rdr2", title: "Red Dead Redemption 2" },
  { id: "robloxplayerbeta", title: "Roblox" },
  { id: "rocketleague", title: "Rocket League" },
  { id: "rustclient", title: "Rust" },
  { id: "sauerbraten", title: "Sauerbraten" },
  { id: "stardew valley", title: "Stardew Valley" },
  { id: "supertuxkart", title: "SuperTuxKart" },
  { id: "tf_linux64", title: "Team Fortress 2" },
  { id: "terraria", title: "Terraria" },
  { id: "valorant-win64-shipping", title: "VALORANT" },
  { id: "valheim", title: "Valheim" },
  { id: "warframe.x64", title: "Warframe" },
  { id: "osu!", title: "osu!" }
];

const audience = z.enum(['everyone', 'followers', 'following', 'mutuals', 'selected', 'nobody']);
const ids = z.array(z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/)).max(200);
const policy = z.object({ audience, allow: ids, exclude: ids }).strict();
export const privacySchema = z.object({
  paused: z.boolean(),
  games: policy,
  music: policy,
  showNewGames: z.boolean(),
  rules: z.array(z.object({
    title: z.string().trim().min(1).max(300),
    steamId: z.string().regex(/^\d{1,24}$/).optional(),
    show: z.boolean(),
  }).strict()).max(500),
}).strict();
export type Privacy = z.infer<typeof privacySchema>;
type Relation = { isFollowing: boolean; isFollowedBy: boolean };
export const defaultPrivacy: Privacy = {
  paused: false, showNewGames: true, rules: [],
  games: { audience: 'mutuals', allow: [], exclude: [] },
  music: { audience: 'mutuals', allow: [], exclude: [] },
};
const collection = () => getDb().collection<{ _id: string; settings: Privacy }>('activity_privacy');

export async function getPrivacy(userId: string) {
  return (await collection().findOne({ _id: userId }))?.settings ?? defaultPrivacy;
}

export async function savePrivacy(userId: string, settings: Privacy) {
  await collection().updateOne({ _id: userId }, { $set: { settings } }, { upsert: true });
}

export function canSee(rule: Privacy['games'], viewerId: string, relation: Relation) {
  if (rule.exclude.includes(viewerId)) return false;
  switch (rule.audience) {
    case 'everyone': return true;
    case 'followers': return relation.isFollowing;
    case 'following': return relation.isFollowedBy;
    case 'mutuals': return relation.isFollowing && relation.isFollowedBy;
    case 'selected': return rule.allow.includes(viewerId);
    default: return false;
  }
}

export function showGame(settings: Privacy, title: string, steamId?: string) {
  const normalized = title.trim().normalize('NFKC').toLowerCase();
  const matches = settings.rules.filter(rule =>
    (steamId && rule.steamId === steamId) || rule.title.normalize('NFKC').toLowerCase() === normalized);
  return matches.length ? matches.every(rule => rule.show) : settings.showNewGames;
}
