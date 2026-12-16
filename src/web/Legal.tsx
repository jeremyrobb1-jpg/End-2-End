// The privacy policy and the terms. Both describe what this software actually does;
// when the software changes, these pages change with it. Facts about who runs the
// site come from site.ts, and a fact that is not set there is left out, not guessed.
import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { PublicShell } from './Public';
import { SITE } from './site';

const us = SITE.legalName ? `${SITE.legalName}, which operates end2end` : 'the operator of end2end';

function Contact({ what }: { what: string }) {
  return SITE.contactEmail ? (
    <p>
      {what} Write to <a href={`mailto:${SITE.contactEmail}`}>{SITE.contactEmail}</a>.
    </p>
  ) : (
    <p>{what} Ask the person who gave you access to end2end, or the admin of your organization, who can reach us directly.</p>
  );
}

function LegalPage({ title, lead, children }: { title: string; lead: string; children: ReactNode }) {
  return (
    <PublicShell title={`${title} · end2end`}>
      <header className="page-head">
        <h1>{title}</h1>
        <p>{lead}</p>
        <p className="legal-date">Last updated {SITE.legalUpdated}</p>
      </header>
      <article className="prose legal">{children}</article>
    </PublicShell>
  );
}

export function Privacy() {
  return (
    <LegalPage title="Privacy policy" lead="What end2end stores, what it never receives, and who else handles it.">
      <h2>Who this covers</h2>
      <p>
        This policy covers the end2end website and the end2end runner software. "We" and "us" mean {us}. "Your organization" means the company whose
        end2end account you use.
      </p>
      <p>Your organization decides what goes into end2end. We handle that content on its behalf, to run the service for it.</p>

      <h2>What we store</h2>
      <ul>
        <li>
          <strong>Your account.</strong> Your name, email address, role and groups, and your organization's name. Your password is stored only as a
          salted hash, which cannot be turned back into the password.
        </li>
        <li>
          <strong>What your organization puts in.</strong> Skills and their files, versions, tags, review notes, saved tests and their expected
          answers, descriptions of connections, and agents with their tasks, standups and the messages people exchange with them.
        </li>
        <li>
          <strong>A record of activity.</strong> Who imported, changed, reviewed, approved, exported or deployed something, and when. This is the
          audit trail the service exists to keep.
        </li>
        <li>
          <strong>Summaries of runs.</strong> For each run of a skill: the job and skill names, the version, the period, row counts, output file
          names, start time and duration, the name of the machine, the model used and token counts, a short reason if it failed, which try it was, and short notes on
          what was different from the job's last good run, as counts (for example, how many columns are gone).
        </li>
        <li>
          <strong>Health checks.</strong> For each job, what the runner found when it checked the things the job depends on: whether anything
          changed, with the names you gave your sources, counts, the model's name and the names of files the job carries forward. Column names and
          folder paths stay on your machine.
        </li>
        <li>
          <strong>Runner check-ins.</strong> For each machine running the unattended runner: its name, the runner version, the names, schedules and
          settings of its jobs, and whether our activity record still matches the seal that machine keeps.
        </li>
        <li>
          <strong>Connections to AI vendors.</strong> If an admin enters an API key for Claude or ChatGPT, it is stored encrypted and never shown
          again. Keyless sign-in stores identifiers only, none of which is a secret.
        </li>
        <li>
          <strong>Connected assistants.</strong> A record of each assistant or runner that a person has connected, and the tokens that let it act as
          that person.
        </li>
      </ul>

      <h2>What we do not receive</h2>
      <ul>
        <li>The data a runner reads on your machines: the rows, the files and the finished results. A run summary carries names, counts and times.</li>
        <li>The passwords your runner uses to reach your databases. They stay on your machine.</li>
        <li>
          The messages your runner sends to your people. They go from your machine through your own Teams and your own mail server. We are told that
          a message went out and to how many people, not what it said. Recipients set in the job file on your machine are not known to us. Recipients
          chosen on the website are members of your organization, whose addresses we already hold for sign-in.
        </li>
        <li>An API key for scheduled runs. Your machine signs in to the AI vendor through your own identity provider.</li>
        <li>What you type into Claude or ChatGPT. That stays between you and that vendor.</li>
      </ul>

      <h2>How we use it</h2>
      <p>We use what we store to run end2end for your organization, to keep it secure, and to fix faults. That is all.</p>
      <ul>
        <li>We do not sell it.</li>
        <li>We do not use it for advertising.</li>
        <li>We do not use it to train AI models.</li>
      </ul>

      <h2>Who else handles it</h2>
      <ul>
        <li>
          <strong>Render.</strong> end2end and its database are hosted by Render in the United States. Render sees the traffic to the site,
          including IP addresses, as any host does.
        </li>
        <li>
          <strong>Anthropic and OpenAI, only if your organization connects them.</strong> When an admin connects your organization's own Claude or
          ChatGPT API account, end2end sends that vendor what the features need: skills being deployed, saved test prompts, and the instructions and
          messages for agents. This happens under your organization's own agreement with that vendor.
        </li>
      </ul>
      <p>Nobody else. end2end uses no analytics service, no advertising network, and sends no email.</p>

      <h2>Cookies</h2>
      <p>
        end2end sets one cookie when you sign in. It keeps you signed in for up to 14 days and cannot be read by scripts on the page. There are no
        tracking or advertising cookies. The fonts are served from this site, not from a third party.
      </p>
      <p>
        To slow down password guessing, the server remembers the IP address of recent sign-in attempts for 15 minutes. That memory is not written to
        the database.
      </p>

      <h2>How long we keep it</h2>
      <p>
        We keep your organization's content for as long as it uses end2end. An admin can remove a person at any time, which ends that person's
        access at once. The record of activity is kept as it was written, because an audit trail that can be edited is not one.
      </p>
      <Contact what="To close an organization's account and have its content deleted, an admin should contact us." />

      <h2>Security</h2>
      <ul>
        <li>Traffic to the site is encrypted in transit.</li>
        <li>Each organization's records are separated by rules inside the database itself, not only by the application.</li>
        <li>API keys are encrypted before they are stored. Passwords and sign-in tokens are stored as hashes.</li>
        <li>Every uploaded file is scanned for keys and tokens before a version is saved.</li>
      </ul>
      <p>No system is perfectly secure. If we learn that your organization's content was exposed, we will tell its admins without undue delay.</p>

      <h2>Sensitive information</h2>
      <p>
        end2end is for skills: instructions, scripts and templates. Do not put health information, payment card numbers, government identity
        numbers or other regulated personal data into it. end2end is not set up to hold them.
      </p>

      <h2>Your choices</h2>
      <p>
        Your organization's admin can change your role or remove your account. You can ask us for a copy of the personal information we hold
        about you, or ask us to correct or delete it, and we will answer as the law that applies to you requires.
      </p>
      <p>end2end is a tool for work. It is not meant for children, and we do not knowingly collect information from them.</p>

      <h2>Changes to this policy</h2>
      <p>When this policy changes, we will change the date at the top of this page. If the change is significant, we will tell admins first.</p>

      <h2>Contact</h2>
      <Contact what="Questions about privacy are welcome." />
      <p>
        See also the <Link to="/terms">terms of use</Link>.
      </p>
    </LegalPage>
  );
}

export function Terms() {
  return (
    <LegalPage title="Terms of use" lead="The agreement between your organization and end2end, in plain words.">
      <h2>1. The agreement</h2>
      <p>
        These terms cover the end2end website and the end2end runner software. "We" and "us" mean {us}. By using end2end you agree to them. If you
        use end2end for a company, you agree on its behalf and confirm you are allowed to.
      </p>
      <p>end2end is in early access. It is still changing, and parts of it are new and lightly tested.</p>

      <h2>2. Accounts</h2>
      <ul>
        <li>Your organization's admins decide who has access and what each person may do.</li>
        <li>Keep your password to yourself. You are responsible for what is done with your account.</li>
        <li>Tell us promptly if you think someone else has used your account.</li>
      </ul>

      <h2>3. Your content</h2>
      <p>
        Your organization owns what it puts into end2end. You give us permission to store, copy and process it only as needed to run end2end for
        you. We claim no other rights in it.
      </p>
      <p>You are responsible for having the right to upload it. That includes skills you obtained from someone else under their own license.</p>

      <h2>4. What is not allowed</h2>
      <ul>
        <li>Content that is unlawful, or that you have no right to share.</li>
        <li>Malware, or scripts meant to damage or get into systems without permission.</li>
        <li>Passwords, API keys or other credentials inside skills.</li>
        <li>Health information, payment card numbers, government identity numbers or other regulated personal data.</li>
        <li>Trying to reach another organization's content, or to get around the limits of your role.</li>
        <li>Load that harms the service for others, or reselling end2end without our written agreement.</li>
      </ul>

      <h2>5. Your AI accounts and your machines</h2>
      <ul>
        <li>end2end works with Claude and ChatGPT through your organization's own accounts. Their terms and their charges are between you and them.</li>
        <li>The runner is software you install on machines you control. You decide what data it may read, when it runs, and which model it uses.</li>
        <li>You are responsible for those machines, for the access you give the runner, and for what scheduled runs cost at your AI vendor.</li>
      </ul>
      <p>
        We give you a limited, non-exclusive right to install and use the runner within your organization, for use with end2end, for as long as these
        terms apply.
      </p>

      <h2>6. What AI produces</h2>
      <p>
        Skills are run by AI models, and AI models make mistakes. Check what a skill produces before you rely on it. This matters most for figures,
        reports and anything that will be presented as fact.
      </p>
      <p>
        end2end is a tool. It does not give accounting, audit, legal, tax or other professional advice. An approval recorded in end2end is your
        organization's decision, not ours.
      </p>

      <h2>7. Availability and changes</h2>
      <p>
        During early access we make no promise about uptime. end2end may be interrupted, and features may be added, changed or removed. Your admins
        can download a copy of your skills at any time.
      </p>

      <h2>8. Fees</h2>
      <p>
        Early access is free unless we have agreed otherwise with your organization in writing. If end2end later offers paid plans, nothing is charged
        until your organization has agreed to the price.
      </p>

      <h2>9. Ending</h2>
      <p>
        Your organization can stop using end2end at any time. We may suspend or end access if these terms are broken or if use puts the service or
        other organizations at risk. Where we reasonably can, we will warn you first and give you time to download your skills.
      </p>
      <p>
        How content is kept and deleted is described in the <Link to="/privacy">privacy policy</Link>.
      </p>

      <h2>10. No warranty</h2>
      <p>
        end2end is provided as it is. To the extent the law allows, we make no warranties of any kind, including that it is fit for a particular
        purpose, free of errors, or always available.
      </p>

      <h2>11. Limit of liability</h2>
      <p>
        To the extent the law allows, we are not liable for indirect or consequential losses, or for lost profits, revenue or data, arising from the
        use of end2end. Our total liability for any claim is limited to the amount your organization paid us for end2end in the twelve months before
        the claim, or one hundred US dollars if it paid nothing.
      </p>
      <p>Nothing in these terms limits liability that cannot be limited by law.</p>

      <h2>12. Changes to these terms</h2>
      <p>
        When these terms change, we will change the date at the top of this page. If the change is significant, we will tell admins before it takes
        effect. Using end2end after that means you accept the new terms.
      </p>

      <h2>13. General</h2>
      <p>
        These terms are the whole agreement between your organization and us about end2end, unless we have signed a separate agreement, which then
        comes first. If part of these terms cannot be enforced, the rest still applies.
      </p>
      {SITE.governingLaw ? <p>These terms are governed by the laws of {SITE.governingLaw}.</p> : null}

      <h2>14. Contact</h2>
      <Contact what="Questions about these terms, and any notice you need to give us, are welcome." />
    </LegalPage>
  );
}
