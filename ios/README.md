# Tree Scanner (iPhone app for TreeMapper)

A small native app that scans the tree with full control of the iPhone camera, which a web page does
not get: focus, white balance and exposure are locked, low-light boost, HDR and stabilisation are off,
and the frame rate is fixed. One tap per view:

1. **Scan view N**: the tree starts its light sequence (via TreeMapper), the camera meters on the lit
   tree and locks, records one cycle of the sequence (about 17 s), uploads it to TreeMapper, which finds
   the LEDs and saves the view. The app shows the tree with the found LEDs ringed and moves to the next view.
2. Turn the tree, tap **Scan** again.
3. **Build map** when all views are done; check it on the Map tab of TreeMapper in a browser.

The decoding runs on the computer (TreeMapper's video decoder, ffmpeg); the app only films and uploads.

## A. One-time setup on the Mac

1. Install **Xcode** from the Mac App Store (free, large download). Open it once and let it finish
   installing its components.
2. Xcode > **Settings** (⌘,) > **Accounts** > **+** > **Apple ID**: sign in (for TestFlight: the Apple
   ID that is in the Apple Developer Program).
3. Open the `ios/` folder in your checkout, or download `/downloads/TreeMapperScanner.zip` from your running TreeMapper server
   (if Safari warns about the certificate: Show Details > visit this website). Double-click the zip in
   Downloads to unzip it.
4. Double-click **TreeMapperScanner.xcodeproj** to open it in Xcode.
5. In the left sidebar click the blue **TreeMapperScanner** project icon, then under TARGETS click
   **TreeMapperScanner**, then the **Signing & Capabilities** tab:
   - **Automatically manage signing**: on.
   - **Team**: your name / your developer team.
   - **Bundle Identifier**: change it to something only you use, e.g. `com.yourname.treescanner`.
   Xcode creates the signing certificate by itself. No red errors should remain on that page.

## B. Install by cable (fastest, no TestFlight needed)

6. Connect the iPhone with a cable, unlock it, tap **Trust** if it asks.
7. At the top of Xcode, click the device menu (next to "TreeMapperScanner") and pick your iPhone.
8. Press **Run** (the ▶ button, or ⌘R).
9. First time only, on the iPhone: Settings > Privacy & Security > **Developer Mode** > on, restart,
   confirm "Turn On". Then press Run in Xcode again.
10. The app opens: allow **Camera** and **Local Network**.

A paid developer membership keeps this install working for a year; a free Apple ID for 7 days (connect
and press Run again to renew).

## C. Install through TestFlight (no cable; needs the paid Apple Developer Program)

6. Create the app record once: https://appstoreconnect.apple.com > **Apps** > **+** > **New App**:
   - Platform **iOS**; Name: anything not taken on the App Store, e.g. `My Tree Scanner` (it is never
     published); Primary language: English; **Bundle ID**: the one from step 5 (if it is not in the
     list yet, do step 7 and press ⌘B once, then reload the page); SKU: `treescanner1`; User access:
     Full Access. **Create**.
7. In Xcode's device menu pick **Any iOS Device (arm64)**.
8. Menu **Product > Archive**. When it finishes, the Organizer window opens.
9. Select the new archive > **Distribute App** > **TestFlight Internal Only** (on older Xcode:
   **App Store Connect** > **Upload**, keep the defaults) > **Distribute**.
10. Wait for the "has completed processing" email (usually 5–30 minutes).
11. App Store Connect > your app > **TestFlight** tab > **Internal Testing** > **+** to create a group
    (e.g. "Me") > add yourself as a tester > add the build to the group. (No export-compliance question:
    the app declares it uses no special encryption.)
12. On the iPhone open the **TestFlight** app (same Apple ID): Tree Scanner shows up > **Install**.

TestFlight builds expire after 90 days. To upload a new version: target > **General** > raise
**Build** (1 → 2), then steps 7–9 again.

## Using it

- Start TreeMapper on the computer first. On first launch enter the HTTPS address printed next to
  **On your phone**. Change it later with the gear button. Tap the status pill to reconnect.
  Use only a trusted home network. The scanner accepts the local server's self-signed certificate.
- Phone on a tripod, portrait, whole tree in the picture; same spot for every view, turn the tree.
- Dark room. The exposure is metered on the lit tree and set one stop darker; if the LEDs look like
  big blobs in the result picture, slide the sun slider darker and scan that view again.
- **Unlock camera** lets it re-meter (e.g. after moving the phone).
- The light sequence keeps running between views; **Build map** stops it and hands the tree back to WLED.
