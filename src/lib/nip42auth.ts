import { finalizeEvent, nip19 } from "nostr-tools";

function nip42(relay: WebSocket, nsec: string, challenge: string) {
  if (!nsec) return;

  let privkey: Uint8Array;
  if (nsec.startsWith("nsec")) {
    const decoded = nip19.decode(nsec);
    if (decoded.type !== "nsec") return;
    privkey = decoded.data as Uint8Array;
  } else {
    privkey = new Uint8Array(Buffer.from(nsec, "hex"));
  }

  relay.send(
    JSON.stringify([
      "AUTH",
      finalizeEvent(
        {
          created_at: Math.floor(Date.now() / 1000),
          kind: 22242,
          tags: [
            ["relay", relay.url],
            ["challenge", challenge],
          ],
          content: "",
        },
        privkey,
      ),
    ]),
  );
}
export default nip42;
