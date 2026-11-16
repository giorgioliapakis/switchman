import { cookies } from 'next/headers';
import { variantFor } from '@switchman/edge';

const HEADLINES: Record<string, string> = {
  default: 'Optimise your conversion rate automatically',
  autopilot: 'Put your landing page on autopilot',
};

export default async function Home() {
  // Server-rendered: only the chosen variant is ever sent to the browser.
  const hero = variantFor(await cookies(), 'home', 'hero') ?? 'default';
  return (
    <main>
      <div data-sm-slot="hero">
        <h1 data-sm-variant={hero} data-testid="hero">{HEADLINES[hero]}</h1>
      </div>
    </main>
  );
}
