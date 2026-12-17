import React from "react";
import { ChevronDown, Mail, Phone } from "lucide-react";
import { redactedContact, type Listing } from "./communityDirectory";
import { directoryPhone } from "./directoryPhone";

const unique = (values: (string | undefined)[]) =>
  [...new Set(values.map(value => value?.trim() ?? "").filter(Boolean))];

function Redacted({ label }: { label: "Email" | "Phone" }) {
  const Icon = label === "Email" ? Mail : Phone;
  return (
    <span className="md-redacted" role="group" aria-label={label}>
      <Icon size={15} aria-hidden />
      <span aria-hidden>{label}</span>
      <span>{redactedContact}</span>
    </span>
  );
}

export function ContactPoints({ emails, phones }: { emails: string[]; phones: string[] }) {
  return (
    <div>
      {emails.map(email => email === redactedContact ? <Redacted key={email} label="Email" /> : (
        <a key={email} href={"mailto:" + encodeURIComponent(email).replace("%40", "@")}>
          <Mail size={15} aria-hidden /> <span>{email}</span>
        </a>
      ))}
      {phones.map(phone => {
        if (phone === redactedContact) return <Redacted key={phone} label="Phone" />;
        const tel = directoryPhone(phone);
        return (
          <a key={phone} href={tel.href}>
            <Phone size={15} aria-hidden /> <span>{tel.label}</span>
          </a>
        );
      })}
    </div>
  );
}

export function ListingContacts({ listings, compact }: { listings: Listing[]; compact: boolean }) {
  const emails = unique(listings.map(row => row.email));
  const phones = unique(listings.map(row => row.phone));
  if (!emails.length && !phones.length) return null;
  const { name, org, kind } = listings[0];
  const points = <ContactPoints emails={emails} phones={phones} />;
  if (!compact) return <div className="md-contact md-inline">{points}</div>;
  return (
    <details className="md-contact">
      <summary aria-label={"Contact " + (name || org)}>
        {kind === "Organization" ? "Office" : "Contact"}
        <ChevronDown size={14} aria-hidden />
      </summary>
      {points}
    </details>
  );
}

type Point = { system: string; value?: string };
export function ProfileContacts({ points = [] }: { points?: Point[] }) {
  const values = (system: string) => unique(points.filter(p => p.system === system).map(p => p.value));
  const emails = values("email");
  const phones = values("phone");
  if (!emails.length && !phones.length) return null;
  return (
    <section aria-label="Directory contacts" className="pp-contacts">
      <div className="md-contact">
        <ContactPoints emails={emails} phones={phones} />
      </div>
    </section>
  );
}
