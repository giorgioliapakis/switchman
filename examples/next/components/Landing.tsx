const HERO: Record<string, string> = {
  default: 'Optimise your conversion rate automatically',
  autopilot: 'Put your landing page on autopilot',
};
const CTA: Record<string, string> = { default: 'Get started', free: 'Start free, self-host it' };

/** Renders exactly one variant per slot; unknown keys fall back to the default. */
export function Landing({ choice }: { choice: Record<string, string> }) {
  const hero = HERO[choice.hero] ? choice.hero : 'default';
  const cta = CTA[choice.cta] ? choice.cta : 'default';
  return (
    <main>
      <div data-sm-slot="hero">
        <h1 data-sm-variant={hero}>{HERO[hero]}</h1>
      </div>
      <div data-sm-slot="cta">
        <button data-sm-variant={cta}>{CTA[cta]}</button>
      </div>
    </main>
  );
}
