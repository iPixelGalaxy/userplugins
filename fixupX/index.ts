/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { MessageObject } from "@api/MessageEvents";
import { Devs } from "@utils/constants";
import definePlugin from "@utils/types";

const X_STATUS = /https?:\/\/(?:www\.|mobile\.)?(?:x|twitter)\.com\/(\w+\/status\/\d+)[^\s<>]*/g;

function fixLinks(msg: MessageObject) {
    msg.content = msg.content.replace(X_STATUS, "https://fixupx.com/$1");
}

export default definePlugin({
    name: "FixupX",
    description: "Rewrites X/Twitter post links you send to fixupx.com",
    authors: [Devs.Ven],
    dependencies: ["MessageEventsAPI"],

    onBeforeMessageSend(_, msg) {
        fixLinks(msg);
    },

    onBeforeMessageEdit(_cid, _mid, msg) {
        fixLinks(msg);
    }
});
