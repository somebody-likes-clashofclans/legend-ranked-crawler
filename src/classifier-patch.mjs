// Keeps the crawler's army/opener naming in line with /wararmies (deduceStrategyName in the bot).
// The decoder files in vendor/ are re-downloaded from the website on every run, so these fixes are applied on top of whatever
// was loaded (inside analyze.mjs's vm context) instead of being edited into vendor/stats.js, where the next sync would erase them.
//
//  1. Electro Dragons are never a "Farming Army". Mass E-Drag (TH16+, 6+ Electro Dragons) is named "E-Drags" like /wararmies does.
//  2. Backpack Arrow (Air Def Snipe): Hydra core + Duke Rocket Backpack + Queen Giant Arrow + no Earthquakes.
//  3. "Pekka Titan Smash": 3 or more P.E.K.K.A Titan Squads (P.E.K.K.A + Electro Titan pairs; 3-squad builds used to land in "Electro Titan Smash"
//     / "P.E.K.K.A Smash"). The site's classifier has no such core and
//     filed these armies (their Healer Squad + Revive) under "Super Yeti Revive".
//  4. "Super Yeti Revive" needs an actual Super Yeti in the army; a Revive spell alone no longer makes it one (same as /wararmies).
//  5. "King Charge (Blizzard Axe)": Barbarian King + Angry Jelly pet + Blizzard Axe, nothing else (the site also asks for Stick Horse + 3 Invisibility).
export const CLASSIFIER_PATCH = String.raw`(function () {
  if (typeof deduceStrategyName !== 'function' || typeof isFarmingArmy !== 'function') return;
  const AIR_SNIPE = 'Backpack Arrow (Air Def Snipe)', AIR_SNIPE_STRATEGY = 'Backpack Arrow Hydra (Air Def Snipe)';
  const PEKKA_CORE = 'Pekka Titan Smash';
  // cores that /wararmies checks BEFORE the P.E.K.K.A Titan rule: they keep their name
  const OUTRANKS_PEKKA = new Set(['Super Bowler Smash', 'Throwers', 'Super Minions + Rocket Balloons (Norman)', 'Fireball Rocketballoons', 'Rocket Balloon Snipe', 'Root Riders', 'Drag LaLo', 'Dragon Riders', 'Duke Charge Hybrid', 'Thrower Totem Spam', 'Meteor Golem Smash', 'Queen Charge Hybrid', 'Mass E-Drag Chain Spam', 'Super Dragon Smash']);

  // 1) farming check without the Electro Dragon rule
  isFarmingArmy = function (parsedArmy) {
    if (!parsedArmy || !parsedArmy.troops) return false;
    let total = 0, sneaky = 0, valk = 0, superBarb = 0;
    for (const t of parsedArmy.troops) {
      const w = (t.count || 0) * (TROOP_HOUSING[t.name] || 1);
      total += w;
      if (t.name === 'Sneaky Goblin') sneaky += w;
      if (t.name === 'Valkyrie') valk += w;
      if (t.name === 'Super Barbarian') superBarb += (t.count || 0);
    }
    if (superBarb > 30) return true;
    if (total === 0) return false;
    return (sneaky / total > 0.65) || (valk / total > 0.75);
  };

  const original = deduceStrategyName;
  const withCoreFixes = function (army, townHall) {
    if (army && army.troops && !isFarmingArmy(army)) {
      let ed = 0; for (const t of army.troops) if (t.name === 'Electro Dragon') ed += (t.count || 0);
      if (ed > 5 && (townHall == null || townHall >= 16)) return { strategy: 'E-Drags', opener: 'Spam Opener', openerRaw: 'Spam Opener', core: 'E-Drags' };
    }
    const res = original(army, townHall);
    // 3) + 4) Pekka Titan Smash / no Super Yeti Revive without a Super Yeti (same rules and order as /wararmies)
    if (res && res.core && army && army.troops) {
      const count = (n) => army.troops.reduce((s, t) => (t.name === n ? s + (t.count || 0) : s), 0);
      let core = res.core;
      if (Math.min(count('P.E.K.K.A'), count('Electro Titan')) >= 3 && !OUTRANKS_PEKKA.has(core)) {
        core = PEKKA_CORE;
      } else if (core === 'Super Yeti Revive' && count('Super Yeti') === 0) {
        if (count('Lava Hound') + count('Ice Hound') > 0) core = 'LaLo Precision Dive';
        else {
          let best = null, bestSpace = 0;
          for (const t of army.troops) {
            if (['Healer', 'Baby Dragon', 'Drop Ship'].includes(t.name)) continue;
            const space = (t.count || 0) * (TROOP_HOUSING[t.name] || 1);
            if (space > bestSpace) { bestSpace = space; best = t.name; }
          }
          core = best ? best + ' Smash' : 'Mixed Army Smash';
        }
      }
      if (core !== res.core) {
        const fixed = Object.assign({}, res, { core });
        fixed.strategy = String(res.strategy).split(capitalizeWords(res.core)).join(capitalizeWords(core));
        return fixed;
      }
    }
    // 2) air defense snipe, decided after the core is known (same rule as /wararmies)
    if (res && res.openerRaw === 'Spam Opener' && res.core === 'Hydra Air Smash' && army) {
      const gear = (h) => new Set([h && h.equip1, h && h.equip2].filter(Boolean));
      const heroes = army.heroes || [];
      const duke = heroes.find((h) => h.name === 'Dragon Duke');
      const queen = heroes.find((h) => h.name === 'Archer Queen');
      const eq = [...(army.spells || []), ...(army.ccSpells || [])].filter((s) => s.name === 'Earthquake').reduce((n, s) => n + (s.count || 0), 0);
      if (duke && gear(duke).has('Rocket Backpack') && queen && gear(queen).has('Giant Arrow') && eq === 0) {
        return { strategy: AIR_SNIPE_STRATEGY, opener: AIR_SNIPE, openerRaw: AIR_SNIPE, core: res.core };
      }
    }
    return res;
  };

  // 5) King Charge (Blizzard Axe) = Barbarian King + Angry Jelly + Blizzard Axe. Applied on top of the result above: it only takes over from the
  // openers /wararmies ranks below it (Totem Spam and the Fireball / Backpack / Zap / Ice Block Revenge openers keep their name).
  const KING_CHARGE = 'King Charge (Blizzard Axe)';
  const OUTRANKS_KING = new Set(['Spam', 'Fireball + Backpack Arrow (Blower)', 'Fireball + Backpack Blower', 'Blower Backpack', 'Fireball + Zap Backpack', 'Zap Backpack', 'Ice Block Revenge Deck', KING_CHARGE]);
  deduceStrategyName = function (army, townHall) {
    const res = withCoreFixes(army, townHall);
    if (!res || !res.core || !army) return res;
    const king = (army.heroes || []).find((h) => h && h.name === 'Barbarian King');
    if (!king || king.pet !== 'Angry Jelly' || ![king.equip1, king.equip2].includes('Blizzard Axe')) return res;
    if (OUTRANKS_KING.has(res.openerRaw) || res.core === 'E-Drags' || res.core === 'Farming Army') return res;
    return Object.assign({}, res, { opener: KING_CHARGE, openerRaw: KING_CHARGE, strategy: capitalizeWords(KING_CHARGE) + ' + ' + capitalizeWords(res.core) });
  };

  // icons for the new opener on the site / reports
  if (typeof OPENER_PARTS === 'object' && !OPENER_PARTS[AIR_SNIPE]) OPENER_PARTS[AIR_SNIPE] = [['equip', 'Rocket Backpack'], ['equip', 'Giant Arrow']];
  if (typeof OPENER_PARTS === 'object') OPENER_PARTS[KING_CHARGE] = [['equip', 'Blizzard Axe'], ['pet', 'Angry Jelly']];
})();`;
