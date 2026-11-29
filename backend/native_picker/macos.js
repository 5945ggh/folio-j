ObjC.import("AppKit");

function run(argv) {
    const request = JSON.parse(argv[0]);
    const types = $.NSMutableArray.alloc.init;
    if (request.extensions.length) {
        try {
            // AppKit loads UniformTypeIdentifiers, which has no JXA BridgeSupport module.
            const UTType = $.NSClassFromString("UTType");
            if (UTType.isNil()) {
                throw Error("UniformTypeIdentifiers unavailable");
            }
            for (const extension of request.extensions) {
                const type = UTType.typeWithFilenameExtension(extension);
                if (type.isNil()) {
                    throw Error("No file type for extension");
                }
                types.addObject(type);
            }
        } catch (_) {
            throw Error("FOLIO_PICKER_FILTER_UNAVAILABLE");
        }
    }

    const app = $.NSApplication.sharedApplication;
    if (app.isNil() || !app.setActivationPolicy($.NSApplicationActivationPolicyAccessory)) {
        throw Error("FOLIO_PICKER_DESKTOP_UNAVAILABLE");
    }
    const panel = $.NSOpenPanel.openPanel;
    if (panel.isNil()) {
        throw Error("FOLIO_PICKER_DESKTOP_UNAVAILABLE");
    }
    const directory = request.mode === "directory";
    panel.setTitle(request.title);
    panel.setCanChooseFiles(!directory);
    panel.setCanChooseDirectories(directory);
    panel.setAllowsMultipleSelection(false);
    panel.setCanCreateDirectories(false);
    if (request.initial_directory !== null) {
        panel.setDirectoryURL($.NSURL.fileURLWithPathIsDirectory(request.initial_directory, true));
    }
    if (request.extensions.length) {
        try {
            panel.setAllowedContentTypes(types);
        } catch (_) {
            throw Error("FOLIO_PICKER_FILTER_UNAVAILABLE");
        }
    }

    app.activateIgnoringOtherApps(true);
    const response = panel.runModal;
    if (response === $.NSModalResponseCancel) {
        return JSON.stringify({ status: "cancelled", path: null });
    }
    if (response !== $.NSModalResponseOK) {
        throw Error("Unexpected NSOpenPanel response");
    }
    const path = ObjC.unwrap(panel.URL.path);
    if (typeof path !== "string" || !path) {
        throw Error("NSOpenPanel returned no path");
    }
    return JSON.stringify({ status: "selected", path });
}
