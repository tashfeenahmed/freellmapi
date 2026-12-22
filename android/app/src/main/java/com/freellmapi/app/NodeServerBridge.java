package com.freellmapi.app;

final class NodeServerBridge {
    static {
        System.loadLibrary("c++_shared");
        System.loadLibrary("node");
        System.loadLibrary("freellm_node");
    }

    private NodeServerBridge() {
    }

    static native int nativeStartNode(String[] args, String[] envKeys, String[] envValues);
}
