import type { Metadata } from "next";
import LegalPage, { Owner } from "../../components/LegalPage";

export const metadata: Metadata = { title: "Terms · Spatial Camera" };

// S19: the operator's terms. Facts only the operator can supply are left as visible placeholders.
export default function TermsPage() {
  return <LegalPage title="Terms">
    <h2>The service</h2>
    <p>Spatial Camera turns photos or a video into a 3D scene. It is an experimental service, marked LAB, offered by <Owner>legal entity</Owner>. By using it you accept these terms and the <a href="/privacy">Privacy</a> page.</p>

    <h2>Your account</h2>
    <p>You sign in through <Owner>sign-in provider</Owner>. You must be at least <Owner>minimum age</Owner> to use the site. You are responsible for what is done through your sign-in.</p>

    <h2>Your content</h2>
    <p>You keep the rights to the photos, videos and scenes you upload or make. You allow the operator to store and process them to run the service for you, and to show a shared scene to anyone who has its link. That permission ends when you delete them, apart from the backups the Privacy page describes.</p>

    <h2>What you may upload</h2>
    <p>Upload only what you have the right to use. Do not upload anything illegal, anything that infringes someone else’s rights, or pictures of people in private places without their consent. Do not try to get around the sign-in, the rate limits or another person’s access.</p>

    <h2>Share links</h2>
    <p>A share link lets anyone who has it view the scene without signing in. You decide whether it allows downloads, and you can revoke it at any time. A revoked link stops working, but copies already downloaded stay with whoever downloaded them.</p>

    <h2 id="report">Reporting a shared scene</h2>
    <p>To report a shared scene that breaks these terms or your rights, write to <Owner>abuse contact</Owner> with its link. The operator can revoke any share link.</p>

    <h2>Fees</h2>
    <p>The service costs <Owner>fees</Owner>.</p>

    <h2>Ending</h2>
    <p>You can stop using the service at any time and delete your captures. The operator may suspend or end your access as set out in <Owner>termination policy</Owner>.</p>

    <h2>Open-source software</h2>
    <p>The site is built with open-source software. Its licences and copyright notices are in the <a href="/third-party-notices.txt">Third-party notices</a>. The HEIC decoder, libheif, is licensed under the LGPL-3.0, and the notices say how to get its source code.</p>

    <h2>No warranty</h2>
    <p>The service is experimental and provided as is. Processing can fail and scenes can be lost, so keep your own copies of your photos. The operator’s liability is limited to <Owner>liability limit</Owner>.</p>

    <h2>Law</h2>
    <p>These terms are governed by the laws of <Owner>jurisdiction</Owner>.</p>

    <h2>Changes</h2>
    <p>The operator may change these terms, and the date below changes when they do. Questions go to <Owner>contact email</Owner>.</p>
    <p>Effective <Owner>effective date</Owner>.</p>
  </LegalPage>;
}
