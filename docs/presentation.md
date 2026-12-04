---
title: Presentation slides
description: An eight-slide deck for presenting the Drowsy Guard research proposal to the lecturer.
---

# Drowsy Guard presentation slides

An eight-slide deck drawn from the [research proposal](research-proposal.md) and
from what the prototype has actually measured so far. It is deliberately short:
concept, flow, fleet monitoring, equipment, current results, conclusion - one idea
per slide, each carried by a picture rather than by bullets.

<div class="dg-download" markdown>

### Slide deck

16:9 widescreen, PowerPoint format, with speaker notes on every slide.

[Download the deck](assets/documents/DrowsyGuard-Presentation.pptx){ .md-button .md-button--primary }

</div>

## Also here: a deck that runs in the browser

A second deck, written independently, covers the same ground as ten slides in a
single self-contained HTML file - no PowerPoint needed. Arrow keys advance it,
`Ctrl+P` prints it as landscape A4, and it falls back to drawings until a real
bench photo and a fleet monitor screenshot are dropped in.

[Open the browser deck](presentation/drowsyguard-slides.html) &middot;
[presenting, exporting and editing it](presentation/browser-deck.md)

The two are alternatives rather than halves of one thing - they were built in
parallel and overlap almost completely, down to the two fleet-monitoring slides
each now carries. Pick whichever suits the room, and retire the other rather than
maintaining both.

## What is on each slide

| # | Slide | The one point it makes |
| --- | --- | --- |
| 1 | Title | What the device is, who built it, and that it runs with no cloud. |
| 2 | Concept | Drowsiness is a **duration**, not a frame - four signs, each with its threshold. |
| 3 | Flow | See → Find → Measure → Confirm → Warn, all five steps on the device. |
| 4 | Fleet - MQTT path | Every alert also leaves the cab: device → broker → fleet monitor, without ever stalling detection. |
| 5 | Fleet - monitor | What the supervisor sees, one alert as published, and what has been measured on hardware so far. |
| 6 | Equipment | Five off-the-shelf parts, about US$ 27 in total. |
| 7 | Where it is now | The measured numbers from the first hardware run, and the gap that remains. |
| 8 | Conclusion | The effort now goes into training the lightweight on-device model. |

## Slides

<figure markdown>
![Title slide: Drowsy Guard, a low-cost IoT system for driver drowsiness detection](assets/images/presentation/slide-1.webp){ loading=lazy }
<figcaption>1 - Title</figcaption>
</figure>

<figure markdown>
![Concept slide: a drowsy driver with the eye, mouth and head cues marked, beside their duration thresholds](assets/images/presentation/slide-2.webp){ loading=lazy }
<figcaption>2 - Concept: eye closure ≥ 1.0 s, long blink > 0.4 s, yawn ≥ 1.2 s, head nod 0.3-1.5 s</figcaption>
</figure>

<figure markdown>
![Flow slide: five steps from camera capture to a spoken warning](assets/images/presentation/slide-3.webp){ loading=lazy }
<figcaption>3 - Flow: See, Find, Measure, Confirm, Warn</figcaption>
</figure>

<figure markdown>
![Fleet path slide: the ESP32-S3 publishes each alert to an MQTT broker, and the fleet monitor in a browser subscribes to the whole fleet](assets/images/presentation/slide-4.webp){ loading=lazy }
<figcaption>4 - Fleet monitoring: device → broker → monitor, and why the path cannot stall detection</figcaption>
</figure>

<figure markdown>
![Fleet monitor slide: a drawing of the monitor page beside the alert payload and the results measured on hardware](assets/images/presentation/slide-5.webp){ loading=lazy }
<figcaption>5 - What the supervisor sees, and what has been measured: 50 / 50 alerts acknowledged over TCP</figcaption>
</figure>

<figure markdown>
![Equipment slide: the five parts with an illustration and price for each](assets/images/presentation/slide-6.webp){ loading=lazy }
<figcaption>6 - Equipment, priced from Appendix A of the proposal</figcaption>
</figure>

<figure markdown>
![Results slide: measured frame rates and inference times from the first hardware run](assets/images/presentation/slide-7.webp){ loading=lazy }
<figcaption>7 - Where it is now, from the 23 August 2026 hardware run</figcaption>
</figure>

<figure markdown>
![Conclusion slide: keep the model light, train it in visible light, judge it per driver](assets/images/presentation/slide-8.webp){ loading=lazy }
<figcaption>8 - Conclusion and the targets that decide success</figcaption>
</figure>

!!! note "The monitor on slide 5 is a drawing"
    It carries the real page's fields with illustrative values, and says so on the
    slide. A screenshot of the [fleet monitor](fleet-monitoring.md) connected to a
    real board is stronger - paste one over it in PowerPoint, using a demo remark
    rather than a real driver's name.

!!! warning "Slide 7 has an empty screenshot panel"
    The dashed panel on the results slide is a deliberate slot for a screenshot of
    the live preview at `192.168.4.1` - face box, landmarks, risk bar and event
    log. Capture one from a running board and drop it in before presenting. The
    numbers beside it are already real and need no change.

## Rebuilding the deck

The deck is generated, not hand-edited, so a change to a threshold or a measured
number is a one-line edit and a rebuild:

```bash
cd scripts/presentation
npm install          # pptxgenjs + sharp, first time only
npm run build        # writes docs/assets/documents/DrowsyGuard-Presentation.pptx
```

`gen_assets.js` draws every illustration - the component art and cue icons as SVG,
the two photographs as crops of `docs/assets/images/drowsy-guard-cover.png` - into
`scripts/presentation/build/`. `build_deck.js` then lays out the eight slides. Neither
the intermediate art nor `node_modules/` is tracked; the built `.pptx` is.

Editing the file directly in PowerPoint works too, but the next rebuild overwrites
it - put lasting changes in `build_deck.js`.
