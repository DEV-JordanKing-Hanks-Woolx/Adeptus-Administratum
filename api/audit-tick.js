import { handleSchedule } from '@vercel/schedules';
import { settings, dbQuery, dispatch } from '../lib/scheduling.js';
import { slackConfig } from '../lib/slack.js';
// Private Vercel schedule trigger; not a public HTTP route.
export const POST=handleSchedule(async()=>{
  const s=settings();
  if(!s.configured||!s.active||process.env.VERCEL_ENV!=='production')return;
  const slack=slackConfig();
  if(process.env.SLACK_WEBHOOK_URL&&!slack)console.warn('Slack webhook setting is invalid; notifications disabled.');
  const result=await dispatch(dbQuery(),{slack});
  console.log('Scheduled audit dispatch:',result);
});
