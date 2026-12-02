# Draft signer notice: server request evidence

**Draft for owner and legal review. Do not publish or enable collection until approved.**

When SignuDoc serves a signing-link page request, serves its document, records consent, receives a request to email or verify a one-time code, records a signature, approval, decline or rejection, or serves a successful file download response, it may record connection evidence. A page request can come from a browser or an automated system; it does not prove that a person opened or read the page. A successful file response records that the server provided the response; SignuDoc cannot tell whether your device fully saved or opened the file. CloudFront adds the viewer IP address and port, network ASN, CloudFront-Viewer-ISP, country, region, city, postal code, metro code, time zone, latitude, longitude, TLS and HTTP versions, JA3 and JA4 fingerprints, header order and count, forwarded protocol, device category indicators, and request identifier to the origin request. Your browser supplies User-Agent, Accept-Language, and Referer; SignuDoc keeps only the referring site's origin. Empty values are not recorded. These network, location, device, and browser observations do not establish a person's identity or intent.

We use this information to document signing actions and successful document requests or downloads, help the sender investigate delivery or access issues, and protect the integrity of the document's audit history.

The sender and people the sender authorizes to manage the envelope can see the detailed evidence in the envelope's access-controlled audit export. Amazon Web Services processes the forwarded connection information to provide CloudFront. SignuDoc does not include these detailed values in routine application logs, webhooks, or the certificate shared with signers.

The evidence is stored as part of the envelope's audit history and is kept and deleted with that envelope under the retention period set for the organization. It does not have a separate, longer retention period.

---

This text is a proposed disclosure, not a statement of legal compliance. Replace or adapt it with the organization's approved privacy language before enabling collection.
