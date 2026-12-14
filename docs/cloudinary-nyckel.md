# Cloudinary images and Nyckel sentiment

Use free accounts without paid overages. Allowances are shared with other apps using those accounts. The counters here are local estimates reset on the first of each UTC month, not a balance check. Timeouts count against the estimate because the operation may have run upstream.

## Cloudinary

Enable the Image Generation add-on on your free environment. In Keys, select Cloudinary and paste the full `cloudinary://API_KEY:API_SECRET@CLOUD_NAME` credential. This is separate from the storage and delivery allowance. The local cap is 50 estimated credits per cloud per month.

Call `POST /v1/images/generations` with a prompt, one image and no size. Choose `flux-2-klein-9b`, `flux-2-flash`, `gpt-image-2.6-flare`, or `recraft-v4.1-utility`. The app requests temporary output at the model's default size and returns the image itself. Editing is not supported.

## Nyckel

Copy **Text Sentiment Analyzer** into your account. In Keys, select Nyckel and paste `clientId:clientSecret:functionId` using that copy's function ID. The local cap is 100 calls per client ID per month.

Use the Decision dashboard or explicitly request `text-sentiment-analyzer` with `POST /v1/decisions`. Provide text and one choice question with this exact instruction and these three labels:

```json
{
  "model": "text-sentiment-analyzer",
  "state": "I love this camera!",
  "questions": {
    "sentiment": {
      "type": "choice",
      "instructions": "Classify sentiment",
      "criteria": { "positive": null, "neutral": null, "negative": null }
    }
  }
}
```

The app sends only the text to the classifier with sample capture disabled. It returns the label and confidence, not a fabricated distribution. Automatic decisions, chat routing and extraction never select Nyckel.
