import { comboParams, parseCombo } from '@switchman/edge';
import { compilePolicy, type Config } from '@switchman/core';
import config from '../../../../switchman.config.json';
import { Landing } from '../../../../components/Landing';

// One static page per variant combination, built ahead of time. The proxy rewrites
// /landing to /sm-v/<combo>/landing, so no cookies() call is needed and the page stays SSG.
export const generateStaticParams = () => comboParams(compilePolicy(config as Config), 'landing');

export default async function Page({ params }: { params: Promise<{ combo: string }> }) {
  return <Landing choice={parseCombo((await params).combo)} />;
}
