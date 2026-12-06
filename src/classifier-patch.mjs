// Keeps the crawler's army/opener naming in line with /wararmies (deduceStrategyName in the bot).
// The decoder files in vendor/ are re-downloaded from the website on every run, so these fixes are applied on top of whatever
// was loaded (inside analyze.mjs's vm context) instead of being edited into vendor/stats.js, where the next sync would erase them.
//
//  1. Electro Dragons are never a "Farming Army". Mass E-Drag (TH16+, 6+ Electro Dragons) is named "E-Drags" like /wararmies does.
//  2. Backpack Arrow (Air Def Snipe): Hydra core + Duke Rocket Backpack + Queen Giant Arrow + no Earthquakes.
export const CLASSIFIER_PATCH = String.raw`(function () {
  if (typeof deduceStrategyName !== 'function' || typeof isFarmingArmy !== 'function') return;
  const AIR_SNIPE = 'Backpack Arrow (Air Def Snipe)', AIR_SNIPE_STRATEGY = 'Backpack Arrow Hydra (Air Def Snipe)';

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
  deduceStrategyName = function (army, townHall) {
    if (army && army.troops && !isFarmingArmy(army)) {
      let ed = 0; for (const t of army.troops) if (t.name === 'Electro Dragon') ed += (t.count || 0);
      if (ed > 5 && (townHall == null || townHall >= 16)) return { strategy: 'E-Drags', opener: 'Spam Opener', openerRaw: 'Spam Opener', core: 'E-Drags' };
    }
    const res = original(army, townHall);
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

  // icons for the new opener on the site / reports
  if (typeof OPENER_PARTS === 'object' && !OPENER_PARTS[AIR_SNIPE]) OPENER_PARTS[AIR_SNIPE] = [['equip', 'Rocket Backpack'], ['equip', 'Giant Arrow']];
})();`;
