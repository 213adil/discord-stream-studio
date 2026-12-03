import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { IptvService } from "../src/services/iptvService.js";

const SAMPLE_M3U = `#EXTM3U
#EXTINF:-1 tvg-id="sep" group-title="FR | SPORT",===== SPORT =====
http://example.com/sep.ts
#EXTINF:-1 tvg-id="cplus.sd" tvg-logo="http://img/c1.png" group-title="FR | CINEMA",FR | Canal+ SD
http://example.com/cplus-sd.ts
#EXTINF:-1 tvg-id="cplus.fhd" tvg-logo="http://img/c2.png" group-title="FR | CINEMA",FR | Canal+ FHD
http://example.com/cplus-fhd.ts
#EXTINF:-1 tvg-id="cplus.foot" tvg-logo="http://img/cf.png" group-title="FR | SPORT",FR | Canal+ Foot FHD
http://example.com/cplus-foot.ts
#EXTINF:-1 tvg-id="bein1" tvg-logo="http://img/b1.png" group-title="FR | SPORT",FR | beIN Sports 1 HD
http://example.com/bein1.ts
`;

function createMockIptvService() {
  const svc = new IptvService({
    mode: "m3u",
    preferredLang: "FR",
    cacheTtlMs: 60_000,
    httpTimeoutMs: 5_000,
    userAgent: "TestAgent",
    m3u: { url: "http://example.com/playlist.m3u" },
    xtream: null,
  });
  svc.channels = svc._parseM3uContent(SAMPLE_M3U);
  svc.lastLoadedAt = Date.now();
  return svc;
}

describe("IptvService (parsing M3U & recherche floue)", () => {
  it("parse correctement une playlist M3U et extrait logos et groupes", () => {
    const svc = createMockIptvService();
    assert.ok(svc.channels.length >= 4);
    const fhd = svc.channels.find((c) => c.name.includes("Canal+ FHD"));
    assert.ok(fhd);
    assert.equal(fhd.group, "FR | CINEMA");
    assert.equal(fhd.logo, "http://img/c2.png");
    assert.equal(fhd.url, "http://example.com/cplus-fhd.ts");
  });

  it("préfère la variante FHD sur SD et ignore les bannières séparateurs lors de la recherche", async () => {
    const svc = createMockIptvService();
    const best = await svc.findBestChannel("canal+");
    assert.ok(best);
    assert.match(best.name, /Canal\+ FHD/i);

    const sportResults = await svc.searchChannels("sport", 10);
    assert.ok(sportResults.length > 0);
    assert.equal(
      sportResults[0].name.includes("====="),
      false,
      "Une bannière séparateur ne doit pas être classée en premier"
    );
  });

  it("propose des candidats de fallback pertinents pour une chaîne", async () => {
    const svc = createMockIptvService();
    const primary = await svc.findBestChannel("canal+");
    const fallbacks = await svc.getFallbackCandidates(primary, 3);
    assert.ok(fallbacks.length >= 1);
    assert.ok(fallbacks.every((f) => f.id !== primary.id));
  });
});
