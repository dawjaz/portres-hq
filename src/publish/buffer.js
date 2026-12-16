// Publikacja przez Buffer (Instagram, TikTok, YouTube Shorts). GraphQL: https://api.buffer.com
// Buffer pobiera pliki z publicznego adresu (nie ma uploadu przez API).
import { isVideo } from "./queue.js";

export const platforms = ["ig", "tt", "yt"];
const SERVICE = { ig: "instagram", tt: "tiktok", yt: "youtube" };
export const missing = env => (env.BUFFER_API_KEY ? [] : ["BUFFER_API_KEY"]);

// uncertain = nie wiadomo, czy Buffer przyjął wpis; wtedy nie wolno ponawiać w ciemno.
async function gql(env, query, variables, fetchImpl) {
  let res, body;
  try {
    res = await fetchImpl("https://api.buffer.com", {
      method: "POST",
      headers: { Authorization: `Bearer ${env.BUFFER_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({ query, variables }),
      signal: AbortSignal.timeout(60000),
    });
    body = await res.json();
  } catch (e) {
    throw Object.assign(new Error("Buffer: brak odpowiedzi (" + e.message + ")"), { uncertain: true });
  }
  if (!res.ok || body.errors?.length) {
    const msg = body.errors?.map(e => e.message).join("; ") || "";
    throw Object.assign(new Error(`Buffer: HTTP ${res.status} ${msg}`.trim()), { uncertain: res.status >= 500 });
  }
  return body.data;
}

export async function channels(env, fetchImpl = globalThis.fetch) {
  const acc = await gql(env, "query { account { organizations { id } } }", {}, fetchImpl);
  const out = [];
  for (const o of acc.account.organizations) {
    const d = await gql(env, "query($input: ChannelsInput!) { channels(input: $input) { id name service } }", { input: { organizationId: o.id } }, fetchImpl);
    out.push(...d.channels);
  }
  return out;
}

async function channelId(env, platform, fetchImpl) {
  const found = (await channels(env, fetchImpl).catch(e => { e.uncertain = false; throw e; })).filter(c => c.service === SERVICE[platform]);
  if (found.length !== 1) throw new Error(`Buffer: ${found.length ? "więcej niż jeden" : "brak"} kanał ${SERVICE[platform]}`);
  return found[0].id;
}

export function buildInput(job, id, urls, now = Date.now()) {
  const input = {
    channelId: id,
    text: job.text,
    schedulingType: "automatic",
    mode: "customScheduled",
    dueAt: new Date(Math.max(job.due_at, now + 2 * 60000)).toISOString(),
    needsApproval: false,
    assets: job.media.map((m, i) => ({ [isVideo(m.name) ? "video" : "image"]: { url: urls[i] } })),
  };
  if (job.platform === "ig") input.metadata = { instagram: { type: isVideo(job.media[0].name) ? "reel" : "post", shouldShareToFeed: true } };
  if (job.platform === "yt") input.metadata = { youtube: { title: job.title, categoryId: "20", madeForKids: false } };
  return input;
}

export async function publish(env, job, urls, fetchImpl = globalThis.fetch) {
  const input = buildInput(job, await channelId(env, job.platform, fetchImpl), urls);
  const d = await gql(env, `mutation($input: CreatePostInput!) { createPost(input: $input) {
    __typename ... on PostActionSuccess { post { id } } ... on MutationError { message } } }`, { input }, fetchImpl);
  const r = d.createPost;
  if (!r.post) throw new Error("Buffer: " + (r.message || r.__typename));
  return { status: "submitted", id: r.post.id };
}

export async function check(env, job, fetchImpl = globalThis.fetch) {
  const d = await gql(env, "query($input: PostInput!) { post(input: $input) { status externalLink error { message } } }", { input: { id: job.external_id } }, fetchImpl);
  const p = d.post;
  if (p.status === "sent") return { status: "published", url: p.externalLink || null };
  if (p.status === "error") return { status: "error", error: "Buffer: " + (p.error?.message || "publikacja nieudana") };
  return null; // jeszcze w drodze
}
