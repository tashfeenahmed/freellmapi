package com.freellmapi.app;

import android.content.Context;
import android.content.res.AssetManager;

import java.io.BufferedReader;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;

final class RuntimeExtractor {
    private static final String ASSET_ROOT = "freellmapi";
    private static final String STAMP_FILE = "runtime-stamp.txt";

    private RuntimeExtractor() {
    }

    static File ensureExtracted(Context context) throws IOException {
        AssetManager assets = context.getAssets();
        String expectedStamp = readAssetText(assets, ASSET_ROOT + "/" + STAMP_FILE).trim();
        File targetDir = new File(context.getFilesDir(), ASSET_ROOT);
        File stampFile = new File(targetDir, STAMP_FILE);

        if (targetDir.isDirectory() && stampFile.isFile()) {
            String currentStamp = readFileText(stampFile).trim();
            if (!expectedStamp.isEmpty() && expectedStamp.equals(currentStamp)) {
                return targetDir;
            }
        }

        File tmpDir = new File(context.getFilesDir(), ASSET_ROOT + ".tmp");
        File oldDir = new File(context.getFilesDir(), ASSET_ROOT + ".old");
        deleteRecursively(tmpDir);
        deleteRecursively(oldDir);

        copyAssetTree(assets, ASSET_ROOT, tmpDir);

        if (targetDir.exists() && !targetDir.renameTo(oldDir)) {
            deleteRecursively(targetDir);
        }
        if (!tmpDir.renameTo(targetDir)) {
            throw new IOException("Failed to activate extracted runtime directory: " + targetDir);
        }
        deleteRecursively(oldDir);
        return targetDir;
    }

    private static void copyAssetTree(AssetManager assets, String assetPath, File outPath) throws IOException {
        String[] children = assets.list(assetPath);
        if (children != null && children.length > 0) {
            if (!outPath.exists() && !outPath.mkdirs()) {
                throw new IOException("Could not create directory: " + outPath);
            }
            for (String child : children) {
                copyAssetTree(assets, assetPath + "/" + child, new File(outPath, child));
            }
            return;
        }

        File parent = outPath.getParentFile();
        if (parent != null && !parent.exists() && !parent.mkdirs()) {
            throw new IOException("Could not create parent directory: " + parent);
        }
        try (InputStream in = assets.open(assetPath);
             FileOutputStream out = new FileOutputStream(outPath)) {
            byte[] buf = new byte[16384];
            int read;
            while ((read = in.read(buf)) != -1) {
                out.write(buf, 0, read);
            }
        }
    }

    private static String readAssetText(AssetManager assets, String assetPath) throws IOException {
        try (InputStream in = assets.open(assetPath);
             BufferedReader reader = new BufferedReader(new InputStreamReader(in, StandardCharsets.UTF_8))) {
            StringBuilder sb = new StringBuilder();
            String line;
            while ((line = reader.readLine()) != null) {
                sb.append(line).append('\n');
            }
            return sb.toString();
        }
    }

    private static String readFileText(File file) throws IOException {
        try (FileInputStream in = new FileInputStream(file);
             BufferedReader reader = new BufferedReader(new InputStreamReader(in, StandardCharsets.UTF_8))) {
            StringBuilder sb = new StringBuilder();
            String line;
            while ((line = reader.readLine()) != null) {
                sb.append(line).append('\n');
            }
            return sb.toString();
        }
    }

    private static void deleteRecursively(File target) {
        if (!target.exists()) return;
        File[] children = target.listFiles();
        if (children != null) {
            for (File child : children) {
                deleteRecursively(child);
            }
        }
        target.delete();
    }
}
