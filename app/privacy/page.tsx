import type { Metadata } from "next";
import LegalPage, { Owner } from "../../components/LegalPage";

export const metadata: Metadata = { title: "Privacy · Spatial Camera" };

// S19: written from what the code does. A change that makes a sentence here untrue changes this page too.
export default function PrivacyPage() {
  return <LegalPage title="Privacy">
    <p>Spatial Camera turns your photos or a video into a 3D scene you can explore. This page says what the site keeps about you, who can see it, and how long it stays.</p>

    <h2>Who runs the site</h2>
    <p>Spatial Camera is run by <Owner>legal entity</Owner>, <Owner>postal address</Owner>. Write to <Owner>contact email</Owner> with any question about this page or your data.</p>

    <h2>Signing in</h2>
    <p>The Studio and your captures are behind a sign-in run by <Owner>sign-in provider</Owner>. When you sign in, the site receives your email address and records it as the owner of each capture you make. The site has no passwords of its own. It sets no cookies, keeps nothing in your browser’s storage, and runs no analytics or advertising code. The sign-in provider may set its own cookies, which its own privacy policy covers.</p>

    <h2>What the site keeps</h2>
    <ul>
      <li>For each capture, its name, your email address, its status, when it reached each processing stage, how many photos or selected video frames it has when measured, how well they aligned, and any processing error.</li>
      <li>Your account’s most recent turn in the processing queue.</li>
      <li>The photos or video you upload, with each photo’s file name, size and type and the video’s size and type.</li>
      <li>What the site makes from them. That is the 3D scene as PLY and SPZ files, a coarse copy that loads first, a quick preview while the scene is built, and the camera positions and sparse 3D points found while aligning your photos.</li>
      <li>If you request a COLMAP package, an additional copy of the aligned photos, estimated camera poses, a sparse 3D model and file checksums. The package follows the capture’s retention and deletion rules.</li>
      <li>For each share link, a one-way hash of the link rather than the link itself, when it was made and revoked, how many times it was opened, and whether it allows downloads.</li>
    </ul>
    <p>Your capture statistics are worked out from these records when you open them.</p>

    <h2>Location in your photos</h2>
    <p>Phones often record where a photo was taken. Before a JPEG photo leaves your browser, the Studio removes its GPS location and removes its XMP and IPTC metadata entirely. It keeps the orientation, focal length and camera make and model, which help build the scene. HEIC photos are converted to JPEG in your browser and lose their location then. PNG files and videos are uploaded as they are, so any location in them stays. Photos uploaded before <Owner>date location removal went live</Owner> were uploaded with their location. A scene can still show where it was made through what it pictures.</p>

    <h2>Where it is kept</h2>
    <p>Records are kept in a Cloudflare D1 database and files in Cloudflare R2 storage, in <Owner>storage location</Owner>. Your photos or video are processed on GPU machines run by <Owner>GPU worker operator</Owner>. A machine downloads the files needed for a job and clears its working copies when the job ends.</p>
    <p>Recovery is off by default. If the operator enables it, the processor can keep a finished scene whose upload failed. The processor keeps at most 10 scenes in a restricted folder and removes copies older than seven days while it runs.</p>

    <h2>Who can see it</h2>
    <p>In the Studio, your captures are visible only to your signed-in account. The site’s operator can access uploaded photos and videos and generated scenes through the Cloudflare account and the GPU machines. <Owner>staff access policy</Owner></p>
    <p>You can make a share link for a finished capture. Anyone who has the link can see the capture’s name and its 3D scene, and can download the PLY file if you allow downloads. They cannot see your photos, your video, your capture report, your COLMAP package, your email address or your other captures. You can revoke a link at any time, and deleting the capture ends all its links. Copies someone already downloaded stay with them.</p>

    <h2>Visitors to a share link</h2>
    <p>Someone opening a share link does not sign in. The site counts each time a share page or embed is opened, without telling visitors apart, and skips known bots and link previews. The visitor’s IP address is used to limit how many requests one client can make in a minute. It is counted by Cloudflare’s rate limiter or in the site’s memory, and is never written to the database or file storage.</p>

    <h2>Other services</h2>
    <p>Every page loads its fonts from Google Fonts (fonts.googleapis.com and fonts.gstatic.com), so Google receives your IP address and browser details. The Studio’s sample scene loads from sparkjs.dev, which receives the same. Cloudflare hosts the site and handles every request.</p>

    <h2>Logs</h2>
    <p>Cloudflare and the sign-in provider may log requests, including IP addresses, under their own terms. These logs are kept for <Owner>log retention</Owner>. The site’s own error logs name captures and files by their ids and contain no email addresses.</p>

    <h2>How long it stays</h2>
    <p>Captures are kept until you delete them. The operator’s retention limit is <Owner>retention period</Owner>.</p>
    <p>A video is deleted once its scene is ready, unless you chose to keep it. If processing fails, the video is kept.</p>
    <p>When you delete a capture, it leaves your list and its share links stop working at once. Its files are removed right away or by a cleanup that runs every five minutes, and a very large capture can take a few runs. Its database record goes about an hour later. When your last capture’s record is removed, the site also removes your account’s scheduling record. Cloudflare keeps point-in-time backups of the database for <Owner>D1 Time Travel period</Owner>, so deleted records remain in those backups until then.</p>
    <p>The site has no button to delete your account or export everything at once. Write to <Owner>contact email</Owner> to have all your data deleted or sent to you.</p>

    <h2>Your rights</h2>
    <p>Depending on where you live, you may have the right to see, correct, delete or move your data, and to object to how it is used. Write to <Owner>contact email</Owner> and you will get an answer within <Owner>response time</Owner>. The site handles your data on the basis of <Owner>lawful basis</Owner>. You can also complain to the data protection authority where you live.</p>

    <h2>Children</h2>
    <p>The site is not meant for anyone under <Owner>minimum age</Owner>.</p>

    <h2>Changes</h2>
    <p>When this page changes, the date below changes with it. See also the <a href="/terms">Terms</a>.</p>
    <p>Effective <Owner>effective date</Owner>.</p>
  </LegalPage>;
}
