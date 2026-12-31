package com.delaguilacorp.telltv;

import android.content.Intent;
import android.net.Uri;
import android.provider.Settings;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import org.json.JSONException;

@CapacitorPlugin(name = "MasterBubble")
public class MasterBubblePlugin extends Plugin {
    @PluginMethod
    public void hasOverlayPermission(PluginCall call) {
        call.resolve(new com.getcapacitor.JSObject().put("granted", Settings.canDrawOverlays(getContext())));
    }

    @PluginMethod
    public void openOverlaySettings(PluginCall call) {
        Intent intent = new Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
            Uri.parse("package:" + getContext().getPackageName()));
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        getContext().startActivity(intent);
        call.resolve();
    }

    @PluginMethod
    public void startBubble(PluginCall call) {
        if (!Settings.canDrawOverlays(getContext())) {
            call.reject("Overlay permission not granted");
            return;
        }
        Intent intent = new Intent(getContext(), MasterBubbleService.class);
        intent.setAction(MasterBubbleService.ACTION_START);
        intent.putExtra("slot", call.getString("slot", "Sincronizando turno"));
        intent.putExtra("remaining", call.getString("remaining", "--:--"));
        intent.putExtra("instructions", call.getString("instructions", "Toca para volver a Tell TV."));
        intent.putExtra("link", call.getString("link", "https://telll-tv-27.onrender.com"));
        androidx.core.content.ContextCompat.startForegroundService(getContext(), intent);
        call.resolve();
    }

    @PluginMethod
    public void updateBubble(PluginCall call) {
        Intent intent = new Intent(getContext(), MasterBubbleService.class);
        intent.setAction(MasterBubbleService.ACTION_UPDATE);
        intent.putExtra("slot", call.getString("slot", "Sincronizando turno"));
        intent.putExtra("remaining", call.getString("remaining", "--:--"));
        intent.putExtra("ready", call.getBoolean("ready", false));
        getContext().startService(intent);
        call.resolve();
    }

    @PluginMethod
    public void stopBubble(PluginCall call) {
        getContext().stopService(new Intent(getContext(), MasterBubbleService.class));
        call.resolve();
    }
}
